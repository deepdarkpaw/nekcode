/**
 * OAuth sign-in for remote MCP servers: nek's credential store, client name, and callback UI.
 * Connections can refresh a token but never open a browser. `/mcp` and `nek mcp login` use a
 * loopback callback or pasted redirect URL with a pre-registered client or dynamic registration.
 * Credentials live in `<agent-dir>/mcp-auth.json`, keyed by server name and URL.
 */

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { oauthErrorHtml, oauthSuccessHtml } from "@earendil-works/pi-ai/utils/oauth-page";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import {
	completeMcpSignIn,
	createMcpAuthProvider as createAuthProvider,
	listenForLoopbackSignIn,
	type McpAuthProvider,
	type McpOAuthServerStore,
	type McpOAuthState,
	McpRefreshLockBusyError,
	McpSignInCancelledError,
	type OAuthCallbackPage,
	type OAuthChallenge,
	type McpOAuthSettings as OAuthSettings,
	startMcpSignIn,
	waitForLoopbackSignIn,
} from "@earendil-works/pi-mcp/oauth";
import lockfile from "proper-lockfile";
import { APP_NAME, getAgentDir } from "../../config.ts";
import { type AuthStorageBackend, FileAuthStorageBackend } from "../../core/auth-storage.ts";

export { type McpAuthProvider, type McpOAuthServerStore, McpSignInCancelledError };
export type McpOAuthSettings = Omit<OAuthSettings, "clientRegistration">;

/** A refresh lock that its holder stopped renewing (the process was killed) is taken over after this. */
const REFRESH_LOCK_STALE_MS = 20_000;
/** How long to wait for another process's refresh: longer than a stale lock lives. */
const REFRESH_LOCK_WAIT_MS = 25_000;
const REFRESH_LOCK_RETRY_MS = 100;

type StoredStates = Record<string, McpOAuthState>;

function parseStates(content: string | undefined): StoredStates {
	if (!content?.trim()) return {};
	const parsed: unknown = JSON.parse(content);
	return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as StoredStates) : {};
}

function serializeStates(states: StoredStates): string {
	return `${JSON.stringify(states, null, 2)}\n`;
}

function storeKey(name: string, serverUrl: string): string {
	return `${mcpNamespace(name)}|${String(new URL(serverUrl))}`;
}

/** Per-server OAuth state (client registration, tokens, pending PKCE verifier) in `mcp-auth.json`. */
export class McpOAuthCredentialStore {
	private readonly backend: AuthStorageBackend;
	/** Directory for the refresh lock files. Without one, refreshes are only serialized in this process. */
	private readonly lockDir: string | undefined;

	constructor(backend?: AuthStorageBackend, lockDir?: string) {
		this.backend = backend ?? new FileAuthStorageBackend(join(getAgentDir(), "mcp-auth.json"));
		this.lockDir = backend ? lockDir : getAgentDir();
	}

	forServer(name: string, serverUrl: string): McpOAuthServerStore {
		const key = storeKey(name, serverUrl);
		return {
			load: () => this.backend.withLock((current) => ({ result: parseStates(current)[key] })),
			save: (state) =>
				this.write((states) => {
					states[key] = state;
				}),
			withRefreshLock: (fn) => this.withRefreshLock(key, fn),
		};
	}

	/**
	 * A lock file per server. When the process exits, proper-lockfile removes the locks it holds; when
	 * it is killed, the lock goes stale because it is no longer renewed, and the next process takes it over.
	 */
	private async withRefreshLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
		if (!this.lockDir) return fn();
		mkdirSync(this.lockDir, { recursive: true, mode: 0o700 });
		const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
		const release = await lockfile
			.lock(join(this.lockDir, `mcp-auth-refresh-${hash}`), {
				realpath: false,
				stale: REFRESH_LOCK_STALE_MS,
				retries: {
					retries: REFRESH_LOCK_WAIT_MS / REFRESH_LOCK_RETRY_MS,
					factor: 1,
					minTimeout: REFRESH_LOCK_RETRY_MS,
					maxTimeout: REFRESH_LOCK_RETRY_MS,
				},
				// The default throws from a timer. A lost lock at worst lets two refreshes overlap.
				onCompromised: () => {},
			})
			.catch((error: unknown) => {
				if (error instanceof Error && "code" in error && error.code === "ELOCKED")
					throw new McpRefreshLockBusyError();
				throw error;
			});
		try {
			return await fn();
		} finally {
			await release().catch(() => undefined);
		}
	}

	/** The stored tokens of a server, for noticing sign-ins done by another process. */
	tokens(name: string, serverUrl: string): McpOAuthState["tokens"] {
		const key = storeKey(name, serverUrl);
		const states = this.backend.withLock((current) => ({ result: parseStates(current) }));
		return states[key]?.tokens;
	}

	/** Returns whether credentials were stored for the server. */
	remove(name: string, serverUrl: string): boolean {
		const key = storeKey(name, serverUrl);
		return this.backend.withLock((current) => {
			const states = parseStates(current);
			const stored = key in states ? key : undefined;
			if (!stored) return { result: false };
			delete states[stored];
			return { result: true, next: serializeStates(states) };
		});
	}

	private write(update: (states: StoredStates) => void): void {
		this.backend.withLock((current) => {
			const states = parseStates(current);
			update(states);
			return { result: undefined, next: serializeStates(states) };
		});
	}
}

/** No Client ID Metadata Document is published or used by nek. */
function clientSettings(settings: McpOAuthSettings): OAuthSettings {
	return { ...settings, clientRegistration: "dcr" };
}

/** The shared non-interactive token/refresh provider with the host's identity and credential lock. */
export function createMcpAuthProvider(options: {
	serverUrl: string;
	store: McpOAuthServerStore;
	settings: () => McpOAuthSettings;
	onChallenge: (challenge: OAuthChallenge) => void;
}): McpAuthProvider {
	return createAuthProvider({ ...options, clientName: APP_NAME, settings: () => clientSettings(options.settings()) });
}

export interface McpSignInPrompt {
	/** Show the authorization URL to the user and open it in a browser. */
	showAuthorizationUrl(url: URL): void;
	/** Ask for the redirect URL from the address bar. An empty reply cancels sign-in. */
	promptForRedirectUrl(signal: AbortSignal): Promise<string | undefined>;
}

function renderCallbackPage(page: OAuthCallbackPage): string {
	return page.ok
		? oauthSuccessHtml("Signed in to the MCP server. You may now close this page.")
		: oauthErrorHtml(page.message, page.details);
}

/** Sign in with the stored grant or, if interaction is required, a local callback or a pasted URL. */
export async function signInMcpServer(options: {
	serverUrl: string;
	store: McpOAuthServerStore;
	settings: McpOAuthSettings;
	challenge?: OAuthChallenge;
	prompt: McpSignInPrompt;
	signal?: AbortSignal;
}): Promise<void> {
	const { serverUrl, store, challenge, prompt, signal } = options;
	if (signal?.aborted) throw new McpSignInCancelledError();
	const settings = clientSettings(options.settings);
	const { callback, redirectUrl } = await listenForLoopbackSignIn({
		serverUrl,
		store,
		settings,
		renderPage: renderCallbackPage,
	});
	try {
		const signIn = { serverUrl, store, settings, redirectUrl, challenge, signal, clientName: APP_NAME };
		const authorization = await startMcpSignIn(signIn);
		if (authorization.kind === "authorized") return;
		prompt.showAuthorizationUrl(new URL(authorization.authorizationUrl));
		const response = await waitForLoopbackSignIn({
			callback,
			authorization,
			promptForRedirectUrl: (promptSignal) => prompt.promptForRedirectUrl(promptSignal),
			signal,
		});
		await completeMcpSignIn({ ...signIn, authorization, response });
	} finally {
		await callback.close();
	}
}
