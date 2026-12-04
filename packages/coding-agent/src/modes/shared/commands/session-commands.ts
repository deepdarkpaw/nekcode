/**
 * Built-in commands without their own UI: /copy, /compact, /quit, /new and /debug. The behavior is the built-in
 * TUI's; OpenTUI follows it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Spacer, Text, visibleWidth } from "@earendil-works/pi-tui";
import { getDebugLogPath } from "../../../config.ts";
import { copyToClipboard } from "../../../utils/clipboard.ts";
import { theme } from "../../interactive/theme/theme.ts";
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

/** `/new`: start a fresh session; the frontend re-renders through the runtime's rebind. */
export const newCommand: SharedCommand = {
	name: "new",
	acceptsArgs: false,
	clearEditor: "before",
	run: async (ctx) => {
		ctx.clearStatusIndicator();
		try {
			const result = await ctx.runtimeHost.newSession();
			if (result.cancelled) {
				return;
			}
			ctx.chat.addChild(new Spacer(1));
			ctx.chat.addChild(new Text(`${theme.fg("accent", "✓ New session started")}`, 1, 1));
			ctx.requestRender();
		} catch (error: unknown) {
			await ctx.handleFatalRuntimeError("Failed to create session", error);
		}
	},
};

/** What the frontend currently shows, for the debug log. */
export interface DebugSnapshot {
	readonly width: number;
	readonly height: number;
	readonly lines: readonly string[];
}

/** Writes the rendered lines and agent messages to the debug log. Returns the log path. */
export function writeDebugLog(snapshot: DebugSnapshot, messages: readonly unknown[]): string {
	const debugLogPath = getDebugLogPath();
	const debugData = [
		`Debug output at ${new Date().toISOString()}`,
		`Terminal: ${snapshot.width}x${snapshot.height}`,
		`Total lines: ${snapshot.lines.length}`,
		"",
		"=== All rendered lines with visible widths ===",
		...snapshot.lines.map((line, idx) => {
			const vw = visibleWidth(line);
			const escaped = JSON.stringify(line);
			return `[${idx}] (w=${vw}) ${escaped}`;
		}),
		"",
		"=== Agent messages (JSONL) ===",
		...messages.map((msg) => JSON.stringify(msg)),
		"",
	].join("\n");

	fs.mkdirSync(path.dirname(debugLogPath), { recursive: true });
	fs.writeFileSync(debugLogPath, debugData);
	return debugLogPath;
}

/** `/debug` (also the global debug key): write the debug log and report its path. */
export const debugCommand: SharedCommand = {
	name: "debug",
	acceptsArgs: false,
	clearEditor: "after",
	hidden: true,
	run: (ctx) => {
		const debugLogPath = writeDebugLog(ctx.debugSnapshot(), ctx.session.messages);
		ctx.chat.addChild(new Spacer(1));
		ctx.chat.addChild(
			new Text(`${theme.fg("accent", "✓ Debug log written")}\n${theme.fg("muted", debugLogPath)}`, 1, 1),
		);
		ctx.requestRender();
	},
};
