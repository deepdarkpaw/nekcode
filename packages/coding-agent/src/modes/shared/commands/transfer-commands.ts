/**
 * Session transfer commands: /export, /import and /share. The behavior and messages are the
 * built-in TUI's; OpenTUI follows it.
 */

import { SessionImportFileNotFoundError } from "../../../core/agent-session-runtime.ts";
import { formatMissingSessionCwdPrompt, MissingSessionCwdError } from "../../../core/session-cwd.ts";
import { shareSession } from "../../interactive/session-share.ts";
import { theme } from "../../interactive/theme/theme.ts";
import type { CommandContext, SharedCommand } from "./context.ts";

/** First path in a command's arguments: a quoted string, or the first whitespace-separated word. */
export function firstPathArgument(args: string | undefined): string | undefined {
	if (!args) return undefined;
	const value = args.trim();
	if (!value) return undefined;
	if (value[0] === '"' || value[0] === "'") {
		const quote = value[0];
		const end = value.indexOf(quote, 1);
		return end < 0 ? undefined : value.slice(1, end);
	}
	return value.split(/\s+/)[0];
}

/** `/export [path]`: `.jsonl` exports the branch as JSONL, anything else as HTML in the current theme. */
export const exportCommand: SharedCommand = {
	name: "export",
	acceptsArgs: true,
	clearEditor: "after",
	run: async (ctx, invocation) => {
		const outputPath = firstPathArgument(invocation.args);
		try {
			if (outputPath?.endsWith(".jsonl")) {
				const filePath = ctx.session.exportToJsonl(outputPath);
				ctx.showStatus(`Session exported to: ${filePath}`);
			} else {
				const filePath = await ctx.session.exportToHtml(outputPath, { themeName: theme.name });
				ctx.showStatus(`Session exported to: ${filePath}`);
			}
		} catch (error: unknown) {
			ctx.showError(`Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
	},
};

/** Asks whether to continue in the fallback directory when a session's cwd no longer exists. */
export async function promptForMissingSessionCwd(
	ctx: Pick<CommandContext, "confirm">,
	error: MissingSessionCwdError,
): Promise<string | undefined> {
	const confirmed = await ctx.confirm("Session cwd not found", formatMissingSessionCwdPrompt(error.issue));
	return confirmed ? error.issue.fallbackCwd : undefined;
}

/** `/import <path.jsonl>`: replaces the current session after a confirmation. */
export const importCommand: SharedCommand = {
	name: "import",
	acceptsArgs: true,
	clearEditor: "after",
	run: async (ctx, invocation) => {
		const inputPath = firstPathArgument(invocation.args);
		if (!inputPath) {
			ctx.showError("Usage: /import <path.jsonl>");
			return;
		}

		const confirmed = await ctx.confirm("Import session", `Replace current session with ${inputPath}?`);
		if (!confirmed) {
			ctx.showStatus("Import cancelled");
			return;
		}

		try {
			ctx.clearStatusIndicator();
			const result = await ctx.runtimeHost.importFromJsonl(inputPath);
			if (result.cancelled) {
				ctx.showStatus("Import cancelled");
				return;
			}
			ctx.showStatus(`Session imported from: ${inputPath}`);
		} catch (error: unknown) {
			if (error instanceof MissingSessionCwdError) {
				const selectedCwd = await promptForMissingSessionCwd(ctx, error);
				if (!selectedCwd) {
					ctx.showStatus("Import cancelled");
					return;
				}
				const result = await ctx.runtimeHost.importFromJsonl(inputPath, selectedCwd);
				if (result.cancelled) {
					ctx.showStatus("Import cancelled");
					return;
				}
				ctx.showStatus(`Session imported from: ${inputPath}`);
				return;
			}
			if (error instanceof SessionImportFileNotFoundError) {
				ctx.showError(`Failed to import session: ${error.message}`);
				return;
			}
			await ctx.handleFatalRuntimeError("Failed to import session", error);
		}
	},
};

/** `/share`: Radius when signed in, else a private gist; a cancellable loader replaces the editor meanwhile. */
export const shareCommand: SharedCommand = {
	name: "share",
	acceptsArgs: false,
	clearEditor: "after",
	run: (ctx) =>
		shareSession({
			session: ctx.session,
			showLoader: (message) => ctx.showEditorLoader(message),
			showStatus: (message) => ctx.showStatus(message),
			showError: (message) => ctx.showError(message),
		}),
};
