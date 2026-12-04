/**
 * Built-in commands that only show information in the transcript: /name, /session, /changelog,
 * /hotkeys and the hidden easter eggs. Moved verbatim from the built-in TUI, whose output both
 * frontends now share.
 */

import { Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { formatCacheWarmingStatus } from "../../../core/cache-warmer.ts";
import { getChangelogPath, normalizeChangelogLinks, parseChangelog } from "../../../utils/changelog.ts";
import { formatTokens } from "../../../utils/format-tokens.ts";
import { ArminComponent } from "../../interactive/components/armin.ts";
import { DynamicBorder } from "../../interactive/components/dynamic-border.ts";
import { EarendilAnnouncementComponent } from "../../interactive/components/earendil-announcement.ts";
import { formatKeyText, keyDisplayText } from "../../interactive/components/keybinding-hints.ts";
import { getSessionUsageDisplay } from "../../interactive/session-statistics.ts";
import { theme } from "../../interactive/theme/theme.ts";
import { type CommandContext, commandMarkdownTheme, type SharedCommand } from "./context.ts";

export const nameCommand: SharedCommand = {
	name: "name",
	acceptsArgs: true,
	clearEditor: "after",
	run: (ctx, invocation) => {
		const name = invocation.text.replace(/^\/name\s*/, "").trim();
		if (!name) {
			const currentName = ctx.session.sessionManager.getSessionName();
			if (currentName) {
				ctx.chat.addChild(new Spacer(1));
				ctx.chat.addChild(new Text(theme.fg("dim", `Session name: ${currentName}`), 1, 0));
			} else {
				ctx.showWarning("Usage: /name <name>");
			}
			ctx.requestRender();
			return;
		}

		ctx.session.setSessionName(name);
		const sessionName = ctx.session.sessionManager.getSessionName();
		if (sessionName !== name) {
			ctx.showWarning(`Session name was normalized from ${JSON.stringify(name)} to ${JSON.stringify(sessionName)}`);
		}
		ctx.chat.addChild(new Spacer(1));
		ctx.chat.addChild(new Text(theme.fg("dim", `Session name set: ${sessionName ?? name}`), 1, 0));
		ctx.requestRender();
	},
};

export const sessionCommand: SharedCommand = {
	name: "session",
	acceptsArgs: false,
	clearEditor: "after",
	run: (ctx) => {
		const stats = ctx.session.getSessionStats();
		const sessionName = ctx.session.sessionManager.getSessionName();
		const entries = ctx.session.sessionManager.getEntries();
		const { promptTokens, uncachedTokens, cacheHitPercent, cacheWaste, usageBreakdown } = getSessionUsageDisplay(
			stats.tokens,
			entries,
			ctx.session.modelRuntime,
		);

		let info = `${theme.bold("Session Info")}\n\n`;
		if (sessionName) {
			info += `${theme.fg("dim", "Name:")} ${sessionName}\n`;
		}
		info += `${theme.fg("dim", "File:")} ${stats.sessionFile ?? "In-memory"}\n`;
		info += `${theme.fg("dim", "ID:")} ${stats.sessionId}\n\n`;
		info += `${theme.bold("Messages")}\n`;
		info += `${theme.fg("dim", "Total:")} ${stats.totalMessages}\n`;
		info += `${theme.fg("dim", "User:")} ${stats.userMessages}\n`;
		info += `${theme.fg("dim", "Assistant:")} ${stats.assistantMessages}\n`;
		info += `${theme.fg("dim", "Tools:")} ${stats.toolCalls} calls, ${stats.toolResults} results\n\n`;
		info += `${theme.bold("Tokens")}\n`;
		// "Input" is the full prompt volume. With cache activity, split it into
		// cached (served from cache) vs uncached (everything else) - the only
		// provider-independent split. Cache writes, where reported, are a detail
		// of the uncached portion.
		const { cacheRead, cacheWrite } = stats.tokens;
		info += `${theme.fg("dim", "Input:")} ${promptTokens.toLocaleString()}\n`;
		if (promptTokens > 0 && (cacheRead > 0 || cacheWrite > 0)) {
			const hitRate = theme.fg("dim", `(${cacheHitPercent.toFixed(1)}%)`);
			info += `  ${theme.fg("dim", "Cached:")} ${cacheRead.toLocaleString()} ${hitRate}\n`;
			const written =
				cacheWrite > 0 ? ` ${theme.fg("dim", `(${cacheWrite.toLocaleString()} written to cache)`)}` : "";
			info += `  ${theme.fg("dim", "Uncached:")} ${uncachedTokens.toLocaleString()}${written}\n`;
		}
		info += `${theme.fg("dim", "Output:")} ${stats.tokens.output.toLocaleString()}\n`;
		info += `${theme.fg("dim", "Total:")} ${stats.tokens.total.toLocaleString()}\n`;

		const cacheWarmingStatus = ctx.session.cacheWarmingStatus;
		info += `\n${theme.bold("Cache Warming")}\n`;
		info += `${theme.fg("dim", "Mode:")} ${ctx.settingsManager.getCacheWarmingMode()}\n`;
		info += `${theme.fg("dim", "Status:")} ${cacheWarmingStatus ? formatCacheWarmingStatus(cacheWarmingStatus) : "Inactive (cache warming unavailable)"}\n`;
		const decision = cacheWarmingStatus?.decision;
		if (decision?.economicsAvailable) {
			info += `${theme.fg("dim", "Cache miss penalty:")} $${decision.missCost.toFixed(3)}\n`;
			info += `${theme.fg("dim", "Refresh cost:")} $${decision.warmCost.toFixed(3)}\n`;
		}

		if (stats.cost > 0 || cacheWaste.missedTokens > 0) {
			info += `\n${theme.bold("Cost")}\n`;
			info += `${theme.fg("dim", "Total:")} $${stats.cost.toFixed(3)}`;
			if (usageBreakdown.length > 1) {
				for (const entry of usageBreakdown) {
					info += `\n  ${theme.fg("dim", `${entry.key}:`)} $${entry.cost.toFixed(3)} ${theme.fg("dim", `(${formatTokens(entry.tokens)} tokens)`)}`;
				}
			}
			if (cacheWaste.missedTokens > 0) {
				const missLabel = cacheWaste.missCount === 1 ? "1 miss" : `${cacheWaste.missCount} misses`;
				const detail = `${cacheWaste.missedTokens.toLocaleString()} tokens, ${missLabel}`;
				info +=
					cacheWaste.missedCost >= 0.0001
						? `\n${theme.fg("dim", "Cache Re-billed:")} $${cacheWaste.missedCost.toFixed(3)} ${theme.fg("dim", `(${detail})`)}`
						: `\n${theme.fg("dim", "Cache Re-billed:")} ${detail}`;
			}
		}

		ctx.chat.addChild(new Spacer(1));
		ctx.chat.addChild(new Text(info, 1, 0));
		ctx.requestRender();
	},
};

export const changelogCommand: SharedCommand = {
	name: "changelog",
	acceptsArgs: false,
	clearEditor: "after",
	run: (ctx) => {
		const changelogPath = getChangelogPath();
		const allEntries = parseChangelog(changelogPath);

		const changelogMarkdown =
			allEntries.length > 0
				? allEntries
						.reverse()
						.map((e) => normalizeChangelogLinks(e.content, e))
						.join("\n\n")
				: "No changelog entries found.";

		ctx.chat.addChild(new Spacer(1));
		ctx.chat.addChild(new DynamicBorder());
		ctx.chat.addChild(new Text(theme.bold(theme.fg("accent", "What's New")), 1, 0));
		ctx.chat.addChild(new Spacer(1));
		ctx.chat.addChild(new Markdown(changelogMarkdown, 1, 1, commandMarkdownTheme(ctx.settingsManager)));
		ctx.chat.addChild(new DynamicBorder());
		ctx.requestRender();
	},
};

export const hotkeysCommand: SharedCommand = {
	name: "hotkeys",
	acceptsArgs: false,
	clearEditor: "after",
	run: (ctx) => showHotkeys(ctx),
};

/** The /hotkeys table: navigation, editing, other, and extension shortcuts. */
export function hotkeysMarkdown(
	ctx: Pick<CommandContext, "session" | "keybindings">,
	platform: NodeJS.Platform = process.platform,
): string {
	// Navigation keybindings
	const cursorUp = keyDisplayText("tui.editor.cursorUp");
	const cursorDown = keyDisplayText("tui.editor.cursorDown");
	const cursorLeft = keyDisplayText("tui.editor.cursorLeft");
	const cursorRight = keyDisplayText("tui.editor.cursorRight");
	const cursorWordLeft = keyDisplayText("tui.editor.cursorWordLeft");
	const cursorWordRight = keyDisplayText("tui.editor.cursorWordRight");
	const cursorLineStart = keyDisplayText("tui.editor.cursorLineStart");
	const cursorLineEnd = keyDisplayText("tui.editor.cursorLineEnd");
	const jumpForward = keyDisplayText("tui.editor.jumpForward");
	const jumpBackward = keyDisplayText("tui.editor.jumpBackward");
	const pageUp = keyDisplayText("tui.editor.pageUp");
	const pageDown = keyDisplayText("tui.editor.pageDown");

	// Editing keybindings
	const submit = keyDisplayText("tui.input.submit");
	const newLine = keyDisplayText("tui.input.newLine");
	const deleteWordBackward = keyDisplayText("tui.editor.deleteWordBackward");
	const deleteWordForward = keyDisplayText("tui.editor.deleteWordForward");
	const deleteToLineStart = keyDisplayText("tui.editor.deleteToLineStart");
	const deleteToLineEnd = keyDisplayText("tui.editor.deleteToLineEnd");
	const yank = keyDisplayText("tui.editor.yank");
	const yankPop = keyDisplayText("tui.editor.yankPop");
	const undo = keyDisplayText("tui.editor.undo");
	const tab = keyDisplayText("tui.input.tab");

	// App keybindings
	const interrupt = keyDisplayText("app.interrupt");
	const clear = keyDisplayText("app.clear");
	const exit = keyDisplayText("app.exit");
	const suspend = keyDisplayText("app.suspend");
	const cycleThinkingLevel = keyDisplayText("app.thinking.cycle");
	const cycleModelForward = keyDisplayText("app.model.cycleForward");
	const selectModel = keyDisplayText("app.model.select");
	const expandTools = keyDisplayText("app.tools.expand");
	const toggleThinking = keyDisplayText("app.thinking.toggle");
	const externalEditor = keyDisplayText("app.editor.external");
	const cycleModelBackward = keyDisplayText("app.model.cycleBackward");
	const copyMessage = keyDisplayText("app.message.copy");
	const followUp = keyDisplayText("app.message.followUp");
	const dequeue = keyDisplayText("app.message.dequeue");
	const pasteImage = keyDisplayText("app.clipboard.pasteImage");

	let hotkeys = `
**Navigation**
| Key | Action |
|-----|--------|
| \`${cursorUp}\` / \`${cursorDown}\` / \`${cursorLeft}\` / \`${cursorRight}\` | Move cursor / browse history |
| \`${cursorWordLeft}\` / \`${cursorWordRight}\` | Move by word |
| \`${cursorLineStart}\` | Start of line |
| \`${cursorLineEnd}\` | End of line |
| \`${jumpForward}\` | Jump forward to character |
| \`${jumpBackward}\` | Jump backward to character |
| \`${pageUp}\` / \`${pageDown}\` | Scroll by page |

**Editing**
| Key | Action |
|-----|--------|
| \`${submit}\` | Send message |
| \`${newLine}\` | New line${platform === "win32" ? " (Ctrl+Enter on Windows Terminal)" : ""} |
| \`${deleteWordBackward}\` | Delete word backwards |
| \`${deleteWordForward}\` | Delete word forwards |
| \`${deleteToLineStart}\` | Delete to start of line |
| \`${deleteToLineEnd}\` | Delete to end of line |
| \`${yank}\` | Paste the most-recently-deleted text |
| \`${yankPop}\` | Cycle through the deleted text after pasting |
| \`${undo}\` | Undo |

**Other**
| Key | Action |
|-----|--------|
| \`${tab}\` | Path completion / accept autocomplete |
| \`${interrupt}\` | Cancel autocomplete / abort streaming |
| \`${clear}\` | Clear editor (first) / exit (second) |
| \`${exit}\` | Exit (when editor is empty) |
| \`${suspend}\` | Suspend to background |
| \`${cycleThinkingLevel}\` | Cycle thinking level |
| \`${cycleModelForward}\` / \`${cycleModelBackward}\` | Cycle models |
| \`${selectModel}\` | Open model selector |
| \`${expandTools}\` | Toggle tool output expansion |
| \`${toggleThinking}\` | Toggle thinking block visibility |
| \`${externalEditor}\` | Edit message in external editor |
| \`${copyMessage}\` | Copy selection or last assistant message |
| \`${followUp}\` | Queue follow-up message |
| \`${dequeue}\` | Restore queued messages |
| \`${pasteImage}\` | Paste image or text from clipboard |
| \`/\` | Slash commands |
| \`!\` | Run bash command |
| \`!!\` | Run bash command (excluded from context) |
`;

	// Add extension-registered shortcuts
	const extensionRunner = ctx.session.extensionRunner;
	const shortcuts = extensionRunner.getShortcuts(ctx.keybindings.getEffectiveConfig());
	if (shortcuts.size > 0) {
		hotkeys += `
**Extensions**
| Key | Action |
|-----|--------|
`;
		for (const [key, shortcut] of shortcuts) {
			const description = shortcut.description ?? shortcut.extensionPath;
			const keyDisplay = formatKeyText(key, { capitalize: true });
			hotkeys += `| \`${keyDisplay}\` | ${description} |\n`;
		}
	}
	return hotkeys;
}

function showHotkeys(ctx: CommandContext): void {
	const hotkeys = hotkeysMarkdown(ctx);
	ctx.chat.addChild(new Spacer(1));
	ctx.chat.addChild(new DynamicBorder());
	ctx.chat.addChild(new Text(theme.bold(theme.fg("accent", "Keyboard Shortcuts")), 1, 0));
	ctx.chat.addChild(new Spacer(1));
	ctx.chat.addChild(new Markdown(hotkeys.trim(), 1, 1, commandMarkdownTheme(ctx.settingsManager)));
	ctx.chat.addChild(new DynamicBorder());
	ctx.requestRender();
}

export const arminsayshiCommand: SharedCommand = {
	name: "arminsayshi",
	acceptsArgs: false,
	clearEditor: "after",
	hidden: true,
	run: (ctx) => {
		ctx.chat.addChild(new Spacer(1));
		ctx.chat.addChild(new ArminComponent(ctx.tui));
		ctx.requestRender();
	},
};

export const dementedelvesCommand: SharedCommand = {
	name: "dementedelves",
	acceptsArgs: false,
	clearEditor: "after",
	hidden: true,
	run: (ctx) => {
		ctx.chat.addChild(new Spacer(1));
		ctx.chat.addChild(new EarendilAnnouncementComponent());
		ctx.requestRender();
	},
};
