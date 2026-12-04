/**
 * Branching commands: /clone and /fork (also the fork key and the double-escape fork). The
 * behavior is the built-in TUI's; only /fork's editor-clearing point differs per frontend.
 */

import { UserMessageSelectorComponent } from "../../interactive/components/user-message-selector.ts";
import type {
	CommandDialogContext,
	CommandEditorContext,
	CommandSessionContext,
	CommandTranscriptContext,
	SharedCommand,
} from "./context.ts";

/** `/clone`: a new session with the whole current branch. */
export const cloneCommand: SharedCommand = {
	name: "clone",
	acceptsArgs: false,
	clearEditor: "before",
	run: async (ctx) => {
		const leafId = ctx.session.sessionManager.getLeafId();
		if (!leafId) {
			ctx.showStatus("Nothing to clone yet");
			return;
		}

		try {
			const result = await ctx.runtimeHost.fork(leafId, { position: "at" });
			if (result.cancelled) {
				ctx.requestRender();
				return;
			}

			ctx.setEditorText("");
			ctx.showStatus("Cloned to new session");
		} catch (error: unknown) {
			ctx.showError(error instanceof Error ? error.message : String(error));
		}
	},
};

/** Pick a user message and fork a new session before it; its text goes into the editor. */
export function showForkSelector(
	ctx: CommandSessionContext & CommandTranscriptContext & CommandDialogContext & CommandEditorContext,
): void {
	const userMessages = ctx.session.getUserMessagesForForking();

	if (userMessages.length === 0) {
		ctx.showStatus("No messages to fork from");
		return;
	}

	const initialSelectedId = userMessages[userMessages.length - 1]?.entryId;

	ctx.showSelector((done) => {
		const selector = new UserMessageSelectorComponent(
			userMessages.map((m) => ({ id: m.entryId, text: m.text })),
			async (entryId) => {
				done();
				try {
					const result = await ctx.runtimeHost.fork(entryId);
					if (result.cancelled) {
						ctx.requestRender();
						return;
					}

					ctx.setEditorText(result.selectedText ?? "");
					ctx.showStatus("Forked to new session");
				} catch (error: unknown) {
					ctx.showError(error instanceof Error ? error.message : String(error));
				}
			},
			() => {
				done();
				ctx.requestRender();
			},
			initialSelectedId,
		);
		return { component: selector, focus: selector.getMessageList() };
	});
}

/**
 * `/fork`. The built-in TUI clears the editor after opening the selector, OpenTUI before; both keep
 * their existing timing.
 */
export function createForkCommand(clearEditor: "before" | "after"): SharedCommand {
	return { name: "fork", acceptsArgs: false, clearEditor, run: (ctx) => showForkSelector(ctx) };
}
