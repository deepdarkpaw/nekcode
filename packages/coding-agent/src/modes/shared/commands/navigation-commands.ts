/**
 * Session navigation: /resume (session selector and switching) and /tree (session tree selector
 * with optional branch summary). The behavior is the built-in TUI's; both frontends register these.
 */

import type { ExtensionCommandContext } from "../../../core/extensions/index.ts";
import { MissingSessionCwdError } from "../../../core/session-cwd.ts";
import { SessionManager } from "../../../core/session-manager.ts";
import { copyToClipboard } from "../../../utils/clipboard.ts";
import { SessionSelectorComponent } from "../../interactive/components/session-selector.ts";
import { TreeSelectorComponent } from "../../interactive/components/tree-selector.ts";
import type {
	CommandContext,
	CommandDialogContext,
	CommandEditorContext,
	CommandSessionContext,
	CommandTranscriptContext,
	SharedCommand,
} from "./context.ts";
import { promptForMissingSessionCwd } from "./transfer-commands.ts";

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// --- /resume ---------------------------------------------------------------------------------------

/** `/resume`: pick a session (this project or all) and switch to it. */
export const resumeCommand: SharedCommand = {
	name: "resume",
	acceptsArgs: false,
	clearEditor: "after",
	run: (ctx) => showSessionSelector(ctx),
};

export function showSessionSelector(
	ctx: CommandSessionContext & CommandTranscriptContext & CommandDialogContext,
): void {
	const sessionManager = ctx.session.sessionManager;
	ctx.showSelector((done) => {
		const selector = new SessionSelectorComponent(
			(onProgress, signal) =>
				SessionManager.list(sessionManager.getCwd(), sessionManager.getSessionDir(), onProgress, signal),
			(onProgress, signal) =>
				sessionManager.usesDefaultSessionDir()
					? SessionManager.listAll(onProgress, signal)
					: SessionManager.listAll(sessionManager.getSessionDir(), onProgress, signal),
			async (sessionPath) => {
				done();
				await resumeSession(ctx, sessionPath);
			},
			() => {
				done();
				ctx.requestRender();
			},
			() => {
				void ctx.shutdown();
			},
			() => ctx.requestRender(),
			{
				renameSession: async (sessionFilePath: string, nextName: string | undefined) => {
					const next = (nextName ?? "").trim();
					if (!next) return;
					const mgr = SessionManager.open(sessionFilePath);
					mgr.appendSessionInfo(next);
				},
				showRenameHint: true,
				keybindings: ctx.keybindings,
			},
			sessionManager.getSessionFile(),
		);
		return { component: selector, focus: selector };
	});
}

/**
 * Switch to a session file. A missing session cwd asks whether to use the current one; other
 * failures are fatal (the runtime may already have torn down the old session).
 */
export async function resumeSession(
	ctx: Pick<
		CommandContext,
		| "clearStatusIndicator"
		| "runtimeHost"
		| "createProjectTrustContext"
		| "showStatus"
		| "confirm"
		| "handleFatalRuntimeError"
	>,
	sessionPath: string,
	options?: Parameters<ExtensionCommandContext["switchSession"]>[1],
): Promise<{ cancelled: boolean }> {
	ctx.clearStatusIndicator();
	try {
		const result = await ctx.runtimeHost.switchSession(sessionPath, {
			withSession: options?.withSession,
			projectTrustContextFactory: (cwd) => ctx.createProjectTrustContext(cwd),
		});
		if (result.cancelled) {
			return result;
		}
		ctx.showStatus("Resumed session");
		return result;
	} catch (error: unknown) {
		if (error instanceof MissingSessionCwdError) {
			const selectedCwd = await promptForMissingSessionCwd(ctx, error);
			if (!selectedCwd) {
				ctx.showStatus("Resume cancelled");
				return { cancelled: true };
			}
			const result = await ctx.runtimeHost.switchSession(sessionPath, {
				cwdOverride: selectedCwd,
				withSession: options?.withSession,
				projectTrustContextFactory: (cwd) => ctx.createProjectTrustContext(cwd),
			});
			if (result.cancelled) {
				return result;
			}
			ctx.showStatus("Resumed session in current cwd");
			return result;
		}
		return ctx.handleFatalRuntimeError("Failed to resume session", error);
	}
}

// --- /tree -----------------------------------------------------------------------------------------

/** `/tree`: navigate the session tree, optionally summarizing the branch being left. */
export const treeCommand: SharedCommand = {
	name: "tree",
	acceptsArgs: false,
	clearEditor: "after",
	run: (ctx) => showTreeSelector(ctx),
};

/**
 * The tree selector. Escape in the summary question, or a cancelled summary, reopens the tree at
 * the same entry; escape in the custom-instructions editor returns to the summary question.
 */
export function showTreeSelector(
	ctx: CommandSessionContext & CommandTranscriptContext & CommandDialogContext & CommandEditorContext,
	initialSelectedId?: string,
): void {
	const sessionManager = ctx.session.sessionManager;
	const tree = sessionManager.getTree();
	const realLeafId = sessionManager.getLeafId();
	const initialFilterMode = ctx.settingsManager.getTreeFilterMode();

	if (tree.length === 0) {
		ctx.showStatus("No entries in session");
		return;
	}

	ctx.showSelector((done) => {
		const selector = new TreeSelectorComponent(
			tree,
			realLeafId,
			ctx.terminalRows(),
			async (entryId) => {
				// Selecting the current leaf is a no-op (already there)
				if (entryId === ctx.session.sessionManager.getLeafId()) {
					done();
					ctx.showStatus("Already at this point");
					return;
				}
				done();
				await navigateToEntry(ctx, entryId);
			},
			() => {
				done();
				ctx.requestRender();
			},
			(entryId, label) => {
				ctx.session.sessionManager.appendLabelChange(entryId, label);
				ctx.requestRender();
			},
			initialSelectedId,
			initialFilterMode,
		);
		selector.onCopy = async (text) => {
			if (!text) {
				ctx.showError("Selected entry has no text to copy");
				return;
			}
			try {
				await copyToClipboard(text);
				ctx.showStatus("Copied selected message to clipboard");
			} catch (error) {
				ctx.showError(errorText(error));
			}
		};
		return { component: selector, focus: selector };
	});
}

async function navigateToEntry(
	ctx: CommandSessionContext & CommandTranscriptContext & CommandDialogContext & CommandEditorContext,
	entryId: string,
): Promise<void> {
	// Loop until the user makes a complete choice or cancels to the tree.
	let wantsSummary = false;
	let customInstructions: string | undefined;

	// Skip the question when the user always wants no summary.
	if (!ctx.settingsManager.getBranchSummarySkipPrompt()) {
		while (true) {
			const summaryChoice = await ctx.select("Summarize branch?", [
				"No summary",
				"Summarize",
				"Summarize with custom prompt",
			]);

			if (summaryChoice === undefined) {
				showTreeSelector(ctx, entryId);
				return;
			}

			wantsSummary = summaryChoice !== "No summary";

			if (summaryChoice === "Summarize with custom prompt") {
				customInstructions = await ctx.editor("Custom summarization instructions");
				if (customInstructions === undefined) {
					continue;
				}
			}
			break;
		}
	}

	// The user committed to navigating: stop the active response first.
	if (ctx.session.isStreaming) {
		ctx.restoreQueuedMessagesToEditor();
		await ctx.session.abort();
	}

	// Recheck after the dialogs and streaming abort, before replacing another operation's UI.
	if (ctx.session.isCompacting) {
		ctx.showError("Wait for the current compaction or tree navigation to finish before navigating the session tree.");
		return;
	}

	let releaseSummaryEscape: (() => void) | undefined;
	if (wantsSummary) {
		releaseSummaryEscape = ctx.pushEscapeHandler(() => ctx.session.abortBranchSummary());
		ctx.showBranchSummaryIndicator();
	}

	try {
		const result = await ctx.session.navigateTree(entryId, { summarize: wantsSummary, customInstructions });

		if (result.aborted) {
			ctx.showStatus("Branch summarization cancelled");
			showTreeSelector(ctx, entryId);
			return;
		}
		if (result.cancelled) {
			ctx.showStatus("Navigation cancelled");
			return;
		}

		ctx.reloadTranscript();
		if (result.editorText && !ctx.getEditorText().trim()) {
			ctx.setEditorText(result.editorText);
		}
		ctx.showStatus("Navigated to selected point");
		void ctx.flushCompactionQueue({ willRetry: false });
	} catch (error) {
		ctx.showError(errorText(error));
	} finally {
		if (wantsSummary) {
			ctx.clearStatusIndicator("branchSummary");
		}
		releaseSummaryEscape?.();
	}
}
