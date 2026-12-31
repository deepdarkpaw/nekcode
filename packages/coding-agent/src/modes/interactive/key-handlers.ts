/**
 * The built-in TUI's application keys on the prompt editor: binding every `app.*` action, and the
 * handlers that depend on pi-tui (fullscreen selection copy, right-click paste, suspend, the
 * external editor). Keys shared with OpenTUI are in `modes/shared/editor-keys.ts`.
 */

import type { Component, EditorComponent, TUI } from "@earendil-works/pi-tui";
import { TuiAltScreen, type TuiMainScreen } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import { copyToClipboard, readClipboardText } from "../../utils/clipboard.ts";
import { errorMessage } from "../../utils/errors.ts";
import { showForkSelector } from "../shared/commands/branch-commands.ts";
import type { CommandContext } from "../shared/commands/context.ts";
import { cycleModel, cycleThinkingLevel, showModelSelector } from "../shared/commands/model-commands.ts";
import { showSessionSelector, showTreeSelector } from "../shared/commands/navigation-commands.ts";
import { debugCommand, newCommand } from "../shared/commands/session-commands.ts";
import type { EditorKeys } from "../shared/editor-keys.ts";
import { suspendToBackground } from "../shared/lifecycle.ts";
import type { CustomEditor } from "./components/custom-editor.ts";
import { editInExternalEditor, stopForExternalEditor } from "./external-editor.ts";

/** What the key bindings use from the mode. */
export interface InteractiveKeyHost {
	readonly ui: TUI;
	readonly defaultEditor: CustomEditor;
	readonly keys: EditorKeys;
	session(): AgentSession;
	settingsManager(): SettingsManager;
	editor(): EditorComponent;
	commandContext(): CommandContext;
	toolsExpanded(): boolean;
	setToolsExpanded(expanded: boolean): void;
	toggleThinkingBlocks(): void;
	followUp(): Promise<void>;
	shutdown(): void;
	/** The editor text changed: bash mode follows a leading `!`. */
	onEditorTextChange(text: string): void;
	showStatus(message: string): void;
	showError(message: string): void;
}

/** Bind the application keys on the default editor (handlers read the current editor, so they also serve custom editors). */
export function bindInteractiveKeys(host: InteractiveKeyHost): void {
	const editor = host.defaultEditor;
	const ctx = () => host.commandContext();
	editor.onEscape = () => host.keys.escape();
	editor.onAction("app.clear", () => host.keys.clear());
	// Only called when the editor is empty (enforced by CustomEditor).
	editor.onCtrlD = () => host.shutdown();
	editor.onAction("app.suspend", () => suspendTui(host));
	editor.onAction("app.thinking.cycle", () => cycleThinkingLevel(ctx()));
	editor.onAction("app.model.cycleForward", () => cycleModel(ctx(), "forward"));
	editor.onAction("app.model.cycleBackward", () => cycleModel(ctx(), "backward"));
	// Global debug handler on the TUI (works regardless of focus).
	host.ui.onDebug = () => void debugCommand.run(ctx(), { args: undefined, text: "/debug" });
	editor.onAction("app.model.select", () => showModelSelector(ctx()));
	editor.onAction("app.tools.expand", () => host.setToolsExpanded(!host.toolsExpanded()));
	editor.onAction("app.thinking.toggle", () => host.toggleThinkingBlocks());
	editor.onAction("app.editor.external", () => void openExternalEditor(host));
	editor.onAction(
		"app.message.copy",
		() =>
			void copyLastMessage(
				{
					session: host.session(),
					ui: host.ui,
					showStatus: (message) => host.showStatus(message),
					showError: (message) => host.showError(message),
				},
				{ flashConfirmation: true, preferSelection: true },
			),
	);
	editor.onAction("app.message.followUp", () => host.followUp());
	editor.onAction("app.message.dequeue", () => host.keys.dequeue());
	// The new-session key: like /new, without touching the editor text.
	editor.onAction("app.session.new", () => newCommand.run(ctx(), { args: undefined, text: "/new" }));
	editor.onAction("app.session.tree", () => showTreeSelector(ctx()));
	editor.onAction("app.session.fork", () => showForkSelector(ctx()));
	editor.onAction("app.session.resume", () => showSessionSelector(ctx()));
	editor.onChange = (text: string) => host.onEditorTextChange(text);
	// Ctrl+V: images are attached by path; otherwise plain text is pasted.
	editor.onPasteImage = () => {
		void host.keys.pasteClipboard();
	};
}

/** Suspend to the background (not on Windows); the TUI stops and restarts around it. */
export function suspendTui(host: {
	ui: Pick<TUI, "start" | "stop" | "requestRender">;
	showStatus(message: string): void;
}): void {
	suspendToBackground({
		showStatus: (message) => host.showStatus(message),
		suspend: () => host.ui.stop(),
		resume: () => {
			host.ui.start();
			host.ui.requestRender(true);
		},
	});
}

/** Edit the prompt in the external editor; the TUI stops while it runs. */
async function openExternalEditor(host: InteractiveKeyHost): Promise<void> {
	const editor = host.editor();
	const content = editor.getExpandedText?.() ?? editor.getText();
	try {
		stopForExternalEditor(host.ui);
		const result = await editInExternalEditor({
			command: host.settingsManager().getExternalEditorCommand(),
			content,
		});
		if (result.status === "complete") host.editor().setText(result.content);
	} finally {
		host.ui.start();
		host.ui.requestRender(true);
	}
}

/** Right click: paste clipboard text into the focused component as a bracketed paste. */
export async function pasteOnRightClick(host: {
	renderer: { getFocusedComponent(): Component | null | undefined };
	ui: Pick<TUI, "requestRender">;
}): Promise<void> {
	const target = host.renderer.getFocusedComponent();
	const handleInput = target?.handleInput;
	if (!target || !handleInput) return;
	try {
		const text = await readClipboardText();
		if (!text || host.renderer.getFocusedComponent() !== target) return;
		handleInput.call(target, `\x1b[200~${text}\x1b[201~`);
		host.ui.requestRender();
	} catch {
		// Clipboard errors (no permission, no tool) are ignored.
	}
}

/**
 * The copy key: an active fullscreen selection when copy-on-select is off, else the last assistant
 * message, confirmed with a flash in fullscreen.
 */
export async function copyLastMessage(
	host: {
		session: Pick<AgentSession, "getLastAssistantText">;
		ui: TUI | TuiMainScreen | TuiAltScreen;
		showStatus(message: string): void;
		showError(message: string): void;
	},
	options: { flashConfirmation?: boolean; preferSelection?: boolean } = {},
): Promise<void> {
	const ui = host.ui;
	if (options.preferSelection && ui instanceof TuiAltScreen && !ui.getCopyOnSelect() && ui.hasActiveSelection()) {
		await ui.copyActiveSelectionToClipboard();
		return;
	}
	const text = host.session.getLastAssistantText();
	if (!text) {
		host.showError("No agent messages to copy yet.");
		return;
	}
	try {
		await copyToClipboard(text);
		if (options.flashConfirmation && ui instanceof TuiAltScreen) ui.flash("Copied!");
		else host.showStatus("Copied last agent message to clipboard");
	} catch (error) {
		host.showError(errorMessage(error));
	}
}
