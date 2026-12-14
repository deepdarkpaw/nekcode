/**
 * /login and /logout for both frontends (the built-in TUI's flow): choose the authentication
 * method, then the provider; OAuth runs in a login dialog that shows the auth URL or device code
 * and hosts nested prompts (a selector stacked over the dialog, or the dialog's own input); API
 * key providers prompt in the dialog; providers configured outside the app get an information
 * dialog. After a login the provider's catalog is refreshed and, for a session without a model,
 * the provider's default model is selected.
 *
 * Dialogs stack through `CommandContext.openDialog` (the built-in TUI's editor slot stack,
 * OpenTUI's overlay stack): closing the top one returns to the one below it.
 */

import * as path from "node:path";
import type { Api, AuthEvent, AuthPrompt, Model } from "@earendil-works/pi-ai";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { fuzzyFilter } from "@earendil-works/pi-tui";
import { APP_NAME, getAuthPath, getDocsPath } from "../../../config.ts";
import { defaultModelPerProvider } from "../../../core/model-resolver.ts";
import { CredentialSynchronizationError } from "../../../core/model-runtime.ts";
import { ExtensionSelectorComponent } from "../../interactive/components/extension-selector.ts";
import { LoginDialogComponent } from "../../interactive/components/login-dialog.ts";
import {
	type AuthSelectorProvider,
	formatAuthSelectorProviderType,
	OAuthSelectorComponent,
} from "../../interactive/components/oauth-selector.ts";
import { theme } from "../../interactive/theme/theme.ts";
import type { CommandContext, CommandSessionContext, SharedCommand } from "./context.ts";

const CATALOG_REFRESH_TIMEOUT_MS = 15_000;
const CREDENTIALS_TIMEOUT_MS = 15_000;

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isUnknownModel(model: Model<Api> | undefined): boolean {
	return !!model && model.provider === "unknown" && model.id === "unknown" && model.api === "unknown";
}

function hasDefaultModelProvider(providerId: string): providerId is keyof typeof defaultModelPerProvider {
	return providerId in defaultModelPerProvider;
}

function llamaCppPostLoginGuidance(actionLabel: string, loadedModelCount: number): string {
	return loadedModelCount === 0
		? `${actionLabel}. No llama.cpp models are loaded. Load a model on the llama.cpp server, then use /model to select it.`
		: `${actionLabel}. Use /model to select a loaded llama.cpp model.`;
}

// --- Provider options ------------------------------------------------------------------------------

/** Every provider login method (OAuth and API key per provider), by name; `authType` filters. */
export function loginProviderOptions(
	ctx: Pick<CommandSessionContext, "session">,
	authType?: "oauth" | "api_key",
): AuthSelectorProvider[] {
	const runtime = ctx.session.modelRuntime;
	const options: AuthSelectorProvider[] = [];
	for (const provider of runtime.getProviders()) {
		const authStatus = runtime.getProviderAuthStatus(provider.id);
		const status = authStatus.configured
			? {
					type: runtime.isUsingOAuth(provider.id) ? ("oauth" as const) : ("api_key" as const),
					source: authStatus.label ?? authStatus.source,
				}
			: undefined;
		if ((!authType || authType === "oauth") && provider.auth.oauth) {
			options.push({ id: provider.id, name: provider.name, authType: "oauth", method: provider.auth.oauth, status });
		}
		if ((!authType || authType === "api_key") && provider.auth.apiKey) {
			options.push({
				id: provider.id,
				name: provider.name,
				authType: "api_key",
				method: provider.auth.apiKey,
				status,
			});
		}
	}
	return options.sort((a, b) => a.name.localeCompare(b.name));
}

async function logoutProviderOptions(ctx: CommandContext): Promise<AuthSelectorProvider[]> {
	const runtime = ctx.session.modelRuntime;
	return (await runtime.listCredentials({ signal: AbortSignal.timeout(CREDENTIALS_TIMEOUT_MS) }))
		.map(({ providerId, type }) => ({
			id: providerId,
			name: runtime.getProvider(providerId)?.name ?? providerId,
			authType: type,
			status: { type, source: "stored credential" },
		}))
		.sort((a, b) => a.name.localeCompare(b.name));
}

function findLoginProviderOptions(ctx: CommandContext, providerRef: string): AuthSelectorProvider[] {
	const normalized = providerRef.trim().toLowerCase();
	if (!normalized) return [];
	return loginProviderOptions(ctx).filter(
		(provider) => provider.id.toLowerCase() === normalized || provider.name.toLowerCase() === normalized,
	);
}

// --- /login argument completions -------------------------------------------------------------------

type LoginProviderCompletionOption = { id: string; name: string; authTypes: AuthSelectorProvider["authType"][] };

const AUTH_TYPE_ORDER = { oauth: 0, api_key: 1 } satisfies Record<AuthSelectorProvider["authType"], number>;

function loginProviderCompletionOptions(
	providerOptions: readonly AuthSelectorProvider[],
): LoginProviderCompletionOption[] {
	const byId = new Map<string, LoginProviderCompletionOption>();
	for (const provider of providerOptions) {
		const existing = byId.get(provider.id);
		if (existing) {
			if (!existing.authTypes.includes(provider.authType)) {
				existing.authTypes.push(provider.authType);
				existing.authTypes.sort((a, b) => AUTH_TYPE_ORDER[a] - AUTH_TYPE_ORDER[b]);
			}
			continue;
		}
		byId.set(provider.id, { id: provider.id, name: provider.name, authTypes: [provider.authType] });
	}
	return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/** `/login` argument completions: one entry per provider with its methods, fuzzy over id, name and method. */
export function loginArgumentCompletions(
	ctx: Pick<CommandSessionContext, "session">,
	prefix: string,
): AutocompleteItem[] | null {
	const providers = fuzzyFilter(loginProviderCompletionOptions(loginProviderOptions(ctx)), prefix, (provider) => {
		const authTypes = provider.authTypes
			.map((authType) => `${authType} ${formatAuthSelectorProviderType(authType)}`)
			.join(" ");
		return `${provider.id} ${provider.name} ${authTypes}`;
	});
	if (providers.length === 0) return null;
	return providers.map((provider) => {
		const authTypes = provider.authTypes.map(formatAuthSelectorProviderType).join("/");
		return {
			value: provider.id,
			label: provider.id,
			description: provider.name === provider.id ? authTypes : `${provider.name} · ${authTypes}`,
		};
	});
}

// --- /login ----------------------------------------------------------------------------------------

/** `/login [provider]`. */
export const loginCommand: SharedCommand = {
	name: "login",
	acceptsArgs: true,
	clearEditor: "before",
	run: (ctx, { args }) => handleLogin(ctx, args),
};

async function handleLogin(ctx: CommandContext, providerRef: string | undefined): Promise<void> {
	if (!providerRef) {
		showLoginAuthTypeSelector(ctx);
		return;
	}

	const providerOptions = findLoginProviderOptions(ctx, providerRef);
	if (providerOptions.length === 1) {
		await startProviderLogin(ctx, providerOptions[0]!);
		return;
	}
	if (providerOptions.length > 1) {
		const providerIds = new Set(providerOptions.map((provider) => provider.id));
		if (providerIds.size === 1) {
			showLoginAuthTypeSelector(ctx, providerOptions);
			return;
		}
	}
	showLoginProviderSelector(ctx, undefined, providerRef);
}

async function startProviderLogin(ctx: CommandContext, providerOption: AuthSelectorProvider): Promise<void> {
	if (providerOption.authType === "oauth") {
		await runLoginDialog(ctx, providerOption.id, providerOption.name, "oauth");
	} else if (providerOption.method?.login) {
		await runLoginDialog(ctx, providerOption.id, providerOption.name, "api_key");
	} else {
		showAmbientAuthDialog(ctx, providerOption);
	}
}

/** "Sign in with an account" or "with an API key"; for one provider, only the methods it has. */
function showLoginAuthTypeSelector(ctx: CommandContext, providerOptions?: AuthSelectorProvider[]): void {
	const oauthProvider = providerOptions?.find((provider) => provider.authType === "oauth");
	const oauthLoginLabel =
		oauthProvider?.method && "loginLabel" in oauthProvider.method ? oauthProvider.method.loginLabel : undefined;
	const subscriptionLabel = oauthLoginLabel ?? "Sign in with an account";
	const apiKeyLabel = "Sign in with an API key";
	const availableAuthTypes = providerOptions
		? new Set(providerOptions.map((provider) => provider.authType))
		: new Set<AuthSelectorProvider["authType"]>(["oauth", "api_key"]);
	const options: string[] = [];
	if (availableAuthTypes.has("oauth")) options.push(subscriptionLabel);
	if (availableAuthTypes.has("api_key")) options.push(apiKeyLabel);

	if (options.length === 0) {
		ctx.showStatus("No login methods available.");
		return;
	}
	if (providerOptions && options.length === 1) {
		const providerOption = providerOptions[0];
		if (providerOption) void startProviderLogin(ctx, providerOption);
		return;
	}

	const title = providerOptions?.[0]
		? `Select authentication method for ${providerOptions[0].name}:`
		: "Select authentication method:";
	ctx.showSelector((done) => {
		const selector = new ExtensionSelectorComponent(
			title,
			options,
			(option) => {
				done();
				const authType = option === subscriptionLabel ? "oauth" : "api_key";
				if (providerOptions) {
					const providerOption = providerOptions.find((provider) => provider.authType === authType);
					if (providerOption) void startProviderLogin(ctx, providerOption);
					return;
				}
				showLoginProviderSelector(ctx, authType);
			},
			() => {
				done();
				ctx.requestRender();
			},
		);
		return { component: selector, focus: selector };
	});
}

/** The provider list (optionally for one method); cancelling returns to the method question. */
function showLoginProviderSelector(
	ctx: CommandContext,
	authType?: AuthSelectorProvider["authType"],
	initialSearchInput?: string,
): void {
	const providerOptions = loginProviderOptions(ctx, authType);
	if (providerOptions.length === 0) {
		ctx.showStatus(
			authType === "oauth"
				? "No subscription providers available."
				: authType === "api_key"
					? "No API key providers available."
					: "No login providers available.",
		);
		return;
	}

	ctx.showSelector((done) => {
		const selector = new OAuthSelectorComponent(
			"login",
			providerOptions,
			async (providerId, selectedAuthType) => {
				done();
				const providerOption = providerOptions.find(
					(provider) => provider.id === providerId && provider.authType === selectedAuthType,
				);
				if (providerOption) await startProviderLogin(ctx, providerOption);
			},
			() => {
				done();
				if (authType) showLoginAuthTypeSelector(ctx);
				else ctx.requestRender();
			},
			initialSearchInput,
		);
		return { component: selector, focus: selector };
	});
}

/** A provider configured outside the app: an information dialog closed with Escape. */
function showAmbientAuthDialog(ctx: CommandContext, providerOption: AuthSelectorProvider): void {
	let close = () => {};
	const dialog = new LoginDialogComponent(
		ctx.tui,
		providerOption.id,
		() => close(),
		providerOption.name,
		`${providerOption.name} setup`,
	);
	dialog.showInfo(`${providerOption.method?.name ?? "Authentication"} is configured outside ${APP_NAME}.`, [], true);
	close = ctx.openDialog(dialog).close;
}

/**
 * Run an OAuth or API key login in a login dialog. Escape in the dialog (or in a prompt over it)
 * cancels quietly; other failures are reported.
 */
async function runLoginDialog(
	ctx: CommandContext,
	providerId: string,
	providerName: string,
	method: "oauth" | "api_key",
): Promise<void> {
	const previousModel = ctx.session.model;
	const dialog = new LoginDialogComponent(ctx.tui, providerId, () => {}, providerName);
	if (method === "api_key" && providerId === "amazon-bedrock") {
		dialog.showDetails([
			theme.fg("text", "You can also use an AWS profile, IAM keys, or role-based credentials."),
			theme.fg("muted", "See:"),
			theme.fg("accent", `  ${path.join(getDocsPath(), "providers.md")}`),
		]);
	}
	const hosted = ctx.openDialog(dialog, () => dialog.cancel());

	try {
		await ctx.session.modelRuntime.login(providerId, method, {
			signal: dialog.signal,
			prompt: (prompt) => showAuthPrompt(ctx, dialog, prompt),
			notify: (event) => notifyAuthDialog(dialog, event),
		});
		hosted.close();
		await completeProviderAuthentication(ctx, providerId, providerName, method, previousModel);
	} catch (error: unknown) {
		hosted.close();
		const message = errorText(error);
		const done = method === "oauth" ? `Logged in to ${providerName}` : `Saved API key for ${providerName}`;
		if (error instanceof CredentialSynchronizationError) {
			ctx.showError(`${done}, but local model state could not be synchronized: ${message}`);
		} else if (message !== "Login cancelled") {
			ctx.showError(
				method === "oauth"
					? `Failed to login to ${providerName}: ${message}`
					: `Failed to save API key for ${providerName}: ${message}`,
			);
		}
	}
}

/** A select prompt stacked over the login dialog; choosing or cancelling returns to the dialog. */
function showAuthSelect(ctx: CommandContext, prompt: Extract<AuthPrompt, { type: "select" }>): Promise<string> {
	return new Promise((resolve, reject) => {
		let hosted: { close(): void } | undefined;
		const labels = prompt.options.map((option) => option.label);
		const selector = new ExtensionSelectorComponent(
			prompt.message,
			labels,
			(optionLabel) => {
				hosted?.close();
				const id = prompt.options.find((option) => option.label === optionLabel)?.id;
				if (id) resolve(id);
				else reject(new Error("Login cancelled"));
			},
			() => {
				hosted?.close();
				reject(new Error("Login cancelled"));
			},
		);
		hosted = ctx.openDialog(selector, () => {
			hosted?.close();
			reject(new Error("Login cancelled"));
		});
	});
}

async function showAuthPrompt(ctx: CommandContext, dialog: LoginDialogComponent, prompt: AuthPrompt): Promise<string> {
	let response: Promise<string>;
	if (prompt.type === "select") {
		response = showAuthSelect(ctx, prompt);
	} else if (prompt.type === "manual_code") {
		response = dialog.showManualInput(prompt.message);
	} else {
		response = dialog.showPrompt(prompt.message, prompt.placeholder);
	}
	if (!prompt.signal) return response;
	if (prompt.signal.aborted) throw new Error("Login cancelled");
	const signal = prompt.signal;
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<string>((_resolve, reject) => {
		onAbort = () => reject(new Error("Login cancelled"));
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		return await Promise.race([response, aborted]);
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

function notifyAuthDialog(dialog: LoginDialogComponent, event: AuthEvent): void {
	if (event.type === "auth_url") {
		dialog.showAuth(event.url, event.instructions);
	} else if (event.type === "device_code") {
		dialog.showDeviceCode(event);
		dialog.showWaiting("Waiting for authentication...");
	} else if (event.type === "info") {
		dialog.showInfo(event.message, event.links);
	} else {
		dialog.showProgress(event.message);
	}
}

/**
 * After a login: report where credentials went, refresh the provider's catalog, and for a session
 * without a model select the provider's default model — after the refresh when the catalog does
 * not have it yet (and only if nothing else was selected meanwhile).
 */
export async function completeProviderAuthentication(
	ctx: CommandContext,
	providerId: string,
	providerName: string,
	authType: "oauth" | "api_key",
	previousModel: Model<Api> | undefined,
): Promise<void> {
	const actionLabel = authType === "oauth" ? `Logged in to ${providerName}` : `Saved API key for ${providerName}`;
	const session = ctx.session;
	// Dynamic catalogs may be empty until the first authenticated network refresh.
	const deferSelection =
		isUnknownModel(previousModel) &&
		hasDefaultModelProvider(providerId) &&
		!session.modelRuntime
			.getAvailableSnapshot()
			.some((model) => model.provider === providerId && model.id === defaultModelPerProvider[providerId]);
	const finishAuthentication = async () => {
		let selectedModel: Model<Api> | undefined;
		let selectionError: string | undefined;
		if (isUnknownModel(previousModel)) {
			const providerModels = ctx.session.modelRuntime
				.getAvailableSnapshot()
				.filter((model) => model.provider === providerId);
			// Matches LLAMA_PROVIDER_ID from extensions/llama/provider.ts; kept inline to avoid coupling to the extension.
			if (providerId === "llama.cpp") {
				selectionError = llamaCppPostLoginGuidance(actionLabel, providerModels.length);
			} else if (!hasDefaultModelProvider(providerId)) {
				selectionError = `${actionLabel}, but no default model is configured for provider "${providerId}". Use /model to select a model.`;
			} else if (providerModels.length === 0) {
				selectionError = `${actionLabel}, but no models are available for that provider. Use /model to select a model.`;
			} else {
				const defaultModelId = defaultModelPerProvider[providerId];
				// Radius catalogs vary by account; prefer the provider default, then use catalog order.
				selectedModel =
					providerModels.find((model) => model.id === defaultModelId) ??
					(providerId === "radius" ? providerModels[0] : undefined);
				if (!selectedModel) {
					selectionError = `${actionLabel}, but its default model "${defaultModelId}" is not available. Use /model to select a model.`;
				} else {
					try {
						await ctx.session.setModel(selectedModel, { persist: true });
					} catch (error: unknown) {
						selectedModel = undefined;
						selectionError = `${actionLabel}, but selecting its default model failed: ${errorText(error)}. Use /model to select a model.`;
					}
				}
			}
		}

		ctx.refreshChrome();
		if (selectedModel) {
			ctx.showStatus(`${actionLabel}. Selected ${selectedModel.id}. Credentials saved to ${getAuthPath()}`);
			void ctx.maybeWarnAboutAnthropicSubscriptionAuth(selectedModel);
		} else {
			ctx.showStatus(`${actionLabel}. Credentials saved to ${getAuthPath()}`);
			if (selectionError) ctx.showError(selectionError);
			else void ctx.maybeWarnAboutAnthropicSubscriptionAuth(ctx.session.model);
		}
	};
	if (deferSelection) {
		ctx.showStatus(`${actionLabel}. Credentials saved to ${getAuthPath()}. Refreshing model catalog…`);
	} else {
		await finishAuthentication();
	}

	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), CATALOG_REFRESH_TIMEOUT_MS);
	void session.modelRuntime
		.refresh({ providers: [providerId], signal: controller.signal })
		.then(async (result) => {
			if (result.aborted) {
				ctx.showWarning(`${actionLabel}, but its model catalog refresh timed out; using cached models.`);
			} else if (result.errors.size > 0) {
				ctx.showWarning(`${actionLabel}, but its model catalog could not be refreshed; using cached models.`);
			}
			// Do not replace a model or session selected while the refresh was running.
			if (deferSelection && ctx.session === session && session.model === previousModel) {
				await finishAuthentication();
			}
			ctx.refreshChrome();
			ctx.requestRender();
		})
		.catch((error: unknown) => {
			ctx.showWarning(`${actionLabel}, but its model catalog could not be refreshed: ${errorText(error)}`);
		})
		.finally(() => clearTimeout(timeout));
}

// --- /logout ---------------------------------------------------------------------------------------

/** `/logout`: remove a credential saved by /login. */
export const logoutCommand: SharedCommand = {
	name: "logout",
	acceptsArgs: false,
	clearEditor: "after",
	run: (ctx) => showLogoutSelector(ctx),
};

async function showLogoutSelector(ctx: CommandContext): Promise<void> {
	let providerOptions: AuthSelectorProvider[];
	try {
		providerOptions = await logoutProviderOptions(ctx);
	} catch (error) {
		ctx.showError(`Could not read stored credentials: ${errorText(error)}`);
		return;
	}
	if (providerOptions.length === 0) {
		ctx.showStatus(
			"No stored credentials to remove. /logout only removes credentials saved by /login; environment variables and models.json config are unchanged.",
		);
		return;
	}

	ctx.showSelector((done) => {
		const selector = new OAuthSelectorComponent(
			"logout",
			providerOptions,
			async (providerId: string) => {
				done();
				const providerOption = providerOptions.find((provider) => provider.id === providerId);
				if (!providerOption) return;
				try {
					await ctx.session.modelRuntime.logout(providerOption.id, {
						signal: AbortSignal.timeout(CREDENTIALS_TIMEOUT_MS),
					});
					ctx.refreshChrome();
					ctx.showStatus(
						providerOption.authType === "oauth"
							? `Logged out of ${providerOption.name}`
							: `Removed stored API key for ${providerOption.name}. Environment variables and models.json config are unchanged.`,
					);
				} catch (error: unknown) {
					const message = errorText(error);
					ctx.showError(
						error instanceof CredentialSynchronizationError
							? `Credentials removed for ${providerOption.name}, but local model state could not be synchronized: ${message}`
							: `Logout failed: ${message}`,
					);
				}
			},
			() => {
				done();
				ctx.requestRender();
			},
		);
		return { component: selector, focus: selector };
	});
}
