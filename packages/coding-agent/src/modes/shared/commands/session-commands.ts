/**
 * Built-in commands without their own UI: /copy, /compact and /quit. The behavior is the built-in
 * TUI's; OpenTUI follows it.
 */

import { copyToClipboard } from "../../../utils/clipboard.ts";
import type { SharedCommand } from "./context.ts";

/** `/copy`: the last assistant message to the clipboard (Ctrl+O's selection copy is a key action, not this). */
export const copyCommand: SharedCommand = {
	name: "copy",
	acceptsArgs: false,
	clearEditor: "after",
	run: async (ctx) => {
		const text = ctx.session.getLastAssistantText();
		if (!text) {
			ctx.showError("No agent messages to copy yet.");
			return;
		}
		try {
			await copyToClipboard(text);
			ctx.showStatus("Copied last agent message to clipboard");
		} catch (error) {
			ctx.showError(error instanceof Error ? error.message : String(error));
		}
	},
};

/**
 * `/compact [instructions]`: the session reports progress and errors through compaction events, which
 * show the indicator, route Escape to the abort, and flush queued input when it ends.
 */
export const compactCommand: SharedCommand = {
	name: "compact",
	acceptsArgs: true,
	clearEditor: "before",
	run: async (ctx, invocation) => {
		ctx.clearStatusIndicator();
		try {
			await ctx.session.compact(invocation.args);
		} catch {
			// Ignore, will be emitted as an event
		}
	},
};

/** `/quit`: graceful exit. */
export const quitCommand: SharedCommand = {
	name: "quit",
	acceptsArgs: false,
	clearEditor: "before",
	run: (ctx) => ctx.shutdown(),
};
