/**
 * Binding the current session's extensions to a terminal frontend: the extension UI context, the
 * actions extension commands can take (new session, fork, tree navigation, session switch,
 * reload), abort, shutdown requests and extension errors. Both frontends bind through
 * {@link bindSessionExtensions}.
 */

import type { ExtensionUIContext } from "../../core/extensions/index.ts";
import type { CommandContext } from "./commands/context.ts";
import { resumeSession } from "./commands/navigation-commands.ts";
import type { ProcessLifecycle } from "./process-lifecycle.ts";

export interface SessionBindingHost {
	/** A command context of the current session (read when an action runs). */
	commandContext(): CommandContext;
	uiContext: ExtensionUIContext;
	lifecycle: ProcessLifecycle;
	/** Abort the run and put queued messages back in the editor. */
	abort(): void;
	reload(): Promise<void>;
	showExtensionError(extensionPath: string, error: string, stack?: string): void;
}

export async function bindSessionExtensions(host: SessionBindingHost): Promise<void> {
	const ctx = () => host.commandContext();
	const session = ctx().session;
	await session.bindExtensions({
		uiContext: host.uiContext,
		mode: "tui",
		abortHandler: () => host.abort(),
		commandContextActions: {
			waitForIdle: () => ctx().session.waitForIdle(),
			newSession: async (options) => {
				const c = ctx();
				c.clearStatusIndicator();
				try {
					return await c.runtimeHost.newSession(options);
				} catch (error: unknown) {
					return c.handleFatalRuntimeError("Failed to create session", error);
				}
			},
			fork: async (entryId, options) => {
				const c = ctx();
				try {
					const result = await c.runtimeHost.fork(entryId, options);
					if (!result.cancelled) {
						c.setEditorText(result.selectedText ?? "");
						c.showStatus("Forked to new session");
					}
					return { cancelled: result.cancelled };
				} catch (error: unknown) {
					return c.handleFatalRuntimeError("Failed to fork session", error);
				}
			},
			navigateTree: async (targetId, options) => {
				const c = ctx();
				const result = await c.session.navigateTree(targetId, {
					summarize: options?.summarize,
					customInstructions: options?.customInstructions,
					replaceInstructions: options?.replaceInstructions,
					label: options?.label,
				});
				if (result.cancelled) return { cancelled: true };
				c.reloadTranscript();
				if (result.editorText && !c.getEditorText().trim()) c.setEditorText(result.editorText);
				c.showStatus("Navigated to selected point");
				void c.flushCompactionQueue({ willRetry: false });
				return { cancelled: false };
			},
			switchSession: (sessionPath, options) => resumeSession(ctx(), sessionPath, options),
			reload: () => host.reload(),
		},
		shutdownHandler: () => {
			host.lifecycle.shutdownRequested = true;
			if (ctx().session.isIdle) void host.lifecycle.shutdown();
		},
		onError: (error) => host.showExtensionError(error.extensionPath, error.error, error.stack),
	});
}
