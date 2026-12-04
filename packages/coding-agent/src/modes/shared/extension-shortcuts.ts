/**
 * Extension keyboard shortcuts and built-in command conflict diagnostics, shared by the built-in
 * TUI and OpenTUI. Built-in keybindings win because the editor consults extension shortcuts only
 * for keys it did not handle itself.
 */

import { matchesKey } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { ExtensionContext, ExtensionRunner, ExtensionUIContext } from "../../core/extensions/index.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import type { ResourceDiagnostic } from "../../core/resource-loader.ts";
import type { SessionManager } from "../../core/session-manager.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../core/slash-commands.ts";

/** Warnings for extension commands whose names collide with built-in interactive commands. */
export function builtInCommandConflictDiagnostics(
	extensionRunner: Pick<ExtensionRunner, "getRegisteredCommands">,
): ResourceDiagnostic[] {
	const builtinNames = new Set(BUILTIN_SLASH_COMMANDS.map((command) => command.name));
	return extensionRunner
		.getRegisteredCommands()
		.filter((command) => builtinNames.has(command.name))
		.map((command) => ({
			type: "warning" as const,
			message:
				command.invocationName === command.name
					? `Extension command '/${command.name}' conflicts with built-in interactive command. Skipping in autocomplete.`
					: `Extension command '/${command.name}' conflicts with built-in interactive command. Available as '/${command.invocationName}'.`,
			path: command.sourceInfo.path,
		}));
}

/** Frontend state a shortcut handler context reads. */
export interface ShortcutContextHost {
	readonly session: AgentSession;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;
	createUI(): ExtensionUIContext;
	/** Abort the running turn and move queued messages back to the editor. */
	abort(): void;
	/** Ask the frontend to shut down once the agent settles. */
	requestShutdown(): void;
}

/** Builds the `ExtensionContext` passed to an extension shortcut handler. */
export function createShortcutContext(extensionRunner: ExtensionRunner, host: ShortcutContextHost): ExtensionContext {
	const { session } = host;
	return {
		ui: host.createUI(),
		mode: "tui",
		hasUI: true,
		cwd: host.sessionManager.getCwd(),
		sessionManager: host.sessionManager,
		modelRegistry: extensionRunner.getModelRegistry(),
		model: session.model,
		scopedModels: session.scopedModels,
		thinkingLevel: session.thinkingLevel,
		isIdle: () => session.isIdle,
		isProjectTrusted: () => host.settingsManager.isProjectTrusted(),
		signal: session.agent.signal,
		abort: () => host.abort(),
		hasPendingMessages: () => session.pendingMessageCount > 0,
		shutdown: () => host.requestShutdown(),
		getContextUsage: () => session.getContextUsage(),
		compact: (options) => {
			void (async () => {
				try {
					const result = await session.compact(options?.customInstructions);
					options?.onComplete?.(result);
				} catch (error) {
					options?.onError?.(error instanceof Error ? error : new Error(String(error)));
				}
			})();
		},
		getSystemPrompt: () => session.systemPrompt,
	};
}

/**
 * Installs the extension shortcut handler on the editor, or removes it when the current runner
 * registers none (so a session switch cannot leave the previous session's shortcuts active).
 * Handlers run asynchronously without blocking input; failures go to `showError`.
 */
export function bindExtensionShortcuts(
	editor: { onExtensionShortcut?: (data: string) => boolean },
	extensionRunner: ExtensionRunner,
	keybindings: Pick<KeybindingsManager, "getEffectiveConfig">,
	createContext: () => ExtensionContext,
	showError: (message: string) => void,
): void {
	const shortcuts = extensionRunner.getShortcuts(keybindings.getEffectiveConfig());
	if (shortcuts.size === 0) {
		editor.onExtensionShortcut = undefined;
		return;
	}
	editor.onExtensionShortcut = (data: string) => {
		for (const [shortcutKey, shortcut] of shortcuts) {
			if (!matchesKey(data, shortcutKey)) continue;
			Promise.resolve(shortcut.handler(createContext())).catch((error: unknown) => {
				showError(`Shortcut handler error: ${error instanceof Error ? error.message : String(error)}`);
			});
			return true;
		}
		return false;
	};
}
