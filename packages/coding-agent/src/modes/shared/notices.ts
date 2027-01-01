/**
 * Notices both frontends show about the session's setup: the Anthropic subscription-auth warning,
 * the untrusted-project warning, and saving project trust after a reload of an implicitly trusted
 * session.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import { APP_NAME } from "../../config.ts";
import type { AgentSession } from "../../core/agent-session.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "../../core/trust-manager.ts";
import { errorMessage } from "../../utils/errors.ts";
import { ANTHROPIC_SUBSCRIPTION_AUTH_WARNING, isAnthropicSubscriptionAuthKey } from "../interactive/session-notices.ts";
import { theme } from "../interactive/theme/theme.ts";

export interface NoticeHost {
	session(): AgentSession;
	showWarning(message: string): void;
}

/** Warns, once per process, that Anthropic subscription auth bills extra usage. */
export class AnthropicSubscriptionNotice {
	private shown = false;
	private readonly host: NoticeHost;

	constructor(host: NoticeHost) {
		this.host = host;
	}

	/** Warn when `model` is an Anthropic model used with subscription (OAuth) credentials. */
	async maybeWarn(model: Model<Api> | undefined = this.host.session().model): Promise<void> {
		const session = this.host.session();
		if (session.settingsManager.getWarnings().anthropicExtraUsage === false) return;
		if (this.shown) return;
		if (!model || model.provider !== "anthropic") return;
		try {
			if ((await session.modelRuntime.checkAuth("anthropic"))?.type === "oauth") {
				this.shown = true;
				this.host.showWarning(ANTHROPIC_SUBSCRIPTION_AUTH_WARNING);
				return;
			}
			const apiKey = (await session.modelRuntime.getAuth(model.provider))?.auth.apiKey;
			if (!isAnthropicSubscriptionAuthKey(apiKey)) return;
			this.shown = true;
			this.host.showWarning(ANTHROPIC_SUBSCRIPTION_AUTH_WARNING);
		} catch {
			// Auth lookup failures only skip this warning.
		}
	}
}

/** The transcript warning for an untrusted project with trust-requiring resources, or undefined. */
export function projectTrustWarning(settingsManager: SettingsManager, cwd: string): string | undefined {
	if (settingsManager.isProjectTrusted() || !hasTrustRequiringProjectResources(cwd)) return undefined;
	return theme.fg(
		"warning",
		`This project is not trusted. Project skills, packages and other protected resources are ignored. Use /trust to save a trust decision, then restart ${APP_NAME}.`,
	);
}

/**
 * A session started in a project trusted implicitly (no saved decision) whose project gained
 * trust-requiring resources: the first reload that finds the project trusted saves that decision.
 */
export class ImplicitProjectTrust {
	private cwd: string | undefined;
	private readonly host: NoticeHost & { agentDir(): string };

	constructor(cwd: string | undefined, host: NoticeHost & { agentDir(): string }) {
		this.cwd = cwd;
		this.host = host;
	}

	/** Save the trust decision after a reload; true when it was saved now. */
	saveAfterReload(): boolean {
		const session = this.host.session();
		const cwd = session.sessionManager.getCwd();
		if (this.cwd !== cwd) return false;
		if (!session.settingsManager.isProjectTrusted() || !hasTrustRequiringProjectResources(cwd)) return false;
		const trustStore = new ProjectTrustStore(this.host.agentDir());
		try {
			if (trustStore.get(cwd) !== null) {
				this.cwd = undefined;
				return false;
			}
			trustStore.set(cwd, true);
			this.cwd = undefined;
			return true;
		} catch (error) {
			this.host.showWarning(`Could not save project trust after reload: ${errorMessage(error)}`);
			return false;
		}
	}
}
