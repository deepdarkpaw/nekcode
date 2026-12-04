/**
 * What both frontends report when a session starts: runtime diagnostics and other startup warnings,
 * new changelog entries, and the tmux keyboard check. Each frontend decides where they appear.
 */

import { spawn } from "node:child_process";
import { APP_NAME, VERSION } from "../../config.ts";
import type { AgentSession } from "../../core/agent-session.ts";
import type { AgentSessionRuntimeDiagnostic } from "../../core/agent-session-services.ts";
import { takeUnnotifiedCrash } from "../../core/crash-log.ts";
import { getChangelogPath, getNewEntries, normalizeChangelogLinks, parseChangelog } from "../../utils/changelog.ts";

export interface StartupNoticeTarget {
	session: AgentSession;
	showError(message: string): void;
	showWarning(message: string): void;
	showStatus(message: string): void;
}

export interface StartupNoticeOptions {
	startupDiagnostics?: AgentSessionRuntimeDiagnostic[];
	migratedProviders?: string[];
	modelFallbackMessage?: string;
}

/** Runtime diagnostics, migrated credentials, models.json errors, model fallback, and an unreported crash. */
export function showStartupNotices(target: StartupNoticeTarget, options: StartupNoticeOptions): void {
	for (const diagnostic of options.startupDiagnostics ?? []) {
		if (diagnostic.type === "error") target.showError(diagnostic.message);
		else if (diagnostic.type === "warning") target.showWarning(diagnostic.message);
		else target.showStatus(diagnostic.message);
	}
	if (options.migratedProviders && options.migratedProviders.length > 0) {
		target.showWarning(`Migrated credentials to auth.json: ${options.migratedProviders.join(", ")}`);
	}
	const modelsJsonError = target.session.modelRuntime.getError();
	if (modelsJsonError) target.showError(`models.json error: ${modelsJsonError}`);
	if (options.modelFallbackMessage) target.showWarning(options.modelFallbackMessage);
	const crash = takeUnnotifiedCrash();
	if (crash) {
		target.showWarning(`${APP_NAME} crashed on ${new Date(crash.timestamp).toLocaleString()} (${crash.message}).`);
	}
}

/**
 * Changelog entries newer than the last version shown, as markdown, and records this version as
 * shown. Nothing for a resumed session (it already has messages) or a fresh install (which only
 * records the version).
 */
export function changelogForDisplay(session: AgentSession): string | undefined {
	if (session.state.messages.length > 0) return undefined;
	const settings = session.settingsManager;
	const lastVersion = settings.getLastChangelogVersion();
	if (!lastVersion) {
		settings.setLastChangelogVersion(VERSION);
		return undefined;
	}
	const entries = getNewEntries(parseChangelog(getChangelogPath()), lastVersion);
	if (entries.length === 0) return undefined;
	settings.setLastChangelogVersion(VERSION);
	return entries.map((entry) => normalizeChangelogLinks(entry.content, entry)).join("\n\n");
}

function tmuxOption(option: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		const proc = spawn("tmux", ["show", "-gv", option], { stdio: ["ignore", "pipe", "ignore"] });
		let stdout = "";
		const timer = setTimeout(() => {
			proc.kill();
			resolve(undefined);
		}, 2000);
		proc.stdout?.on("data", (data) => {
			stdout += data.toString();
		});
		proc.on("error", () => {
			clearTimeout(timer);
			resolve(undefined);
		});
		proc.on("close", (code) => {
			clearTimeout(timer);
			resolve(code === 0 ? stdout.trim() : undefined);
		});
	});
}

/** Inside tmux: a warning when its keyboard settings lose modified Enter keys; undefined otherwise or when tmux cannot be queried. */
export async function tmuxKeyboardWarning(): Promise<string | undefined> {
	if (!process.env.TMUX) return undefined;
	const [extendedKeys, extendedKeysFormat] = await Promise.all([
		tmuxOption("extended-keys"),
		tmuxOption("extended-keys-format"),
	]);
	if (extendedKeys === undefined) return undefined;
	if (extendedKeys !== "on" && extendedKeys !== "always") {
		return "tmux extended-keys is off. Modified Enter keys may not work. Add `set -g extended-keys on` to ~/.tmux.conf and restart tmux.";
	}
	if (extendedKeysFormat === "xterm") {
		return "tmux extended-keys-format is xterm. Pi works best with csi-u. Add `set -g extended-keys-format csi-u` to ~/.tmux.conf and restart tmux.";
	}
	return undefined;
}
