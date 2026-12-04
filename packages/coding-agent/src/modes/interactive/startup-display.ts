/**
 * What the built-in TUI shows around startup: the model scope line printed before the TUI starts,
 * and the changelog notice after the loaded resources.
 */

import { type Container, Markdown, type MarkdownTheme, Spacer, Text } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import { DynamicBorder } from "./components/dynamic-border.ts";
import { formatKeyText } from "./components/keybinding-hints.ts";
import { theme } from "./theme/theme.ts";

/** Print the scoped models (and the cycle key) to stdout, when a scope is set. */
export function printModelScope(session: AgentSession, keybindings: KeybindingsManager): void {
	if (session.scopedModels.length === 0) return;
	const modelList = session.scopedModels
		.map((scoped) => `${scoped.model.id}${scoped.thinkingLevel ? `:${scoped.thinkingLevel}` : ""}`)
		.join(", ");
	const cycleKeys = keybindings.getKeys("app.model.cycleForward");
	const cycleHint =
		cycleKeys.length > 0
			? theme.fg("muted", ` (${formatKeyText(cycleKeys.join("/"), { capitalize: true })} to cycle)`)
			: "";
	console.log(theme.fg("dim", `Model scope: ${modelList}${cycleHint}`));
}

/**
 * The changelog between borders: "What's New" with the entries, or one line naming the latest
 * version when the changelog is collapsed.
 */
export function renderChangelogNotice(
	chat: Container,
	changelog: string,
	options: { collapse: boolean; version: string; markdownTheme: MarkdownTheme },
): void {
	if (chat.children.length > 0) chat.addChild(new Spacer(1));
	chat.addChild(new DynamicBorder());
	if (options.collapse) {
		const latestVersion = changelog.match(/##\s+\[?(\d+\.\d+\.\d+)\]?/)?.[1] ?? options.version;
		chat.addChild(
			new Text(`Updated to v${latestVersion}. Use ${theme.bold("/changelog")} to view full changelog.`, 1, 0),
		);
	} else {
		chat.addChild(new Text(theme.bold(theme.fg("accent", "What's New")), 1, 0));
		chat.addChild(new Spacer(1));
		chat.addChild(new Markdown(changelog.trim(), 1, 0, options.markdownTheme));
		chat.addChild(new Spacer(1));
	}
	chat.addChild(new DynamicBorder());
}
