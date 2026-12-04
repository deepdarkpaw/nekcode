/**
 * What a shared built-in slash command needs from a frontend. The built-in TUI and OpenTUI both
 * implement it, so a shared command appends the same pi-tui components to the same kind of chat
 * container and reports through the same notices in both frontends.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { Component, MarkdownTheme, TUI, TuiMode } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../../core/agent-session-runtime.ts";
import type { ProjectTrustContext } from "../../../core/extensions/index.ts";
import type { KeybindingsManager } from "../../../core/keybindings.ts";
import type { SettingsManager } from "../../../core/settings-manager.ts";
import type { StatusIndicatorKind } from "../../interactive/components/status-indicator.ts";
import type { ShareLoader } from "../../interactive/session-share.ts";
import { getMarkdownTheme } from "../../interactive/theme/theme.ts";
import type { DebugSnapshot } from "./session-commands.ts";
import type { SettingsEffect } from "./settings-command.ts";

/** The chat part of the transcript (`chatContainer` in the built-in TUI, `ChatList` in OpenTUI). */
export interface CommandChat {
	addChild(component: Component): unknown;
}

/** The session and the runtime that owns it. */
export interface CommandSessionContext {
	/** The current session; re-read after session switches. */
	readonly session: AgentSession;
	/** Owns the current session: new, import, fork, switch. */
	readonly runtimeHost: AgentSessionRuntime;
	readonly settingsManager: SettingsManager;
	readonly keybindings: KeybindingsManager;
	/** Trust prompts for a session that switches to another project directory. */
	createProjectTrustContext(cwd: string): ProjectTrustContext;
	/** Warn once per run when an Anthropic model uses subscription auth (unless disabled). */
	maybeWarnAboutAnthropicSubscriptionAuth(model: Model<Api> | undefined): Promise<void>;
	shutdown(): Promise<void>;
	/** Report a fatal runtime error, record the crash, restore the terminal and exit. */
	handleFatalRuntimeError(prefix: string, error: unknown): Promise<never>;
}

/** The transcript, notices and the status line. */
export interface CommandTranscriptContext {
	readonly chat: CommandChat;
	/** TUI for components that animate or request renders themselves. */
	readonly tui: TUI;
	requestRender(): void;
	/** Dim status line; consecutive status lines replace each other. */
	showStatus(message: string): void;
	showWarning(message: string): void;
	showError(message: string): void;
	/** Clear the status indicator, or only when it is of `kind`. */
	clearStatusIndicator(kind?: StatusIndicatorKind): void;
	/** Show the "summarizing branch" status indicator. */
	showBranchSummaryIndicator(): void;
	/** Clear the chat and render the current session again (after tree navigation). */
	reloadTranscript(): void;
	/** Terminal size and every rendered line, for the debug log. */
	debugSnapshot(): DebugSnapshot;
	/** Terminal height in rows. */
	terminalRows(): number;
}

/** Dialogs and selectors. */
export interface CommandDialogContext {
	/** Yes/No question; resolves false when dismissed. */
	confirm(title: string, message: string): Promise<boolean>;
	/** Pick one of `options`; resolves undefined when dismissed. */
	select(title: string, options: string[]): Promise<string | undefined>;
	/** Multi-line text editor dialog; resolves undefined when dismissed. */
	editor(title: string, prefill?: string): Promise<string | undefined>;
	/** Show a selector component until it calls `done` (the editor slot, or a modal overlay). */
	showSelector(create: (done: () => void) => SelectorHosting): void;
	/** A cancellable loader in place of the editor until closed. */
	showEditorLoader(message: string): ShareLoader;
	/**
	 * Show `component` in front of the editor, focused, until `close()`. Dialogs stack (the built-in
	 * TUI's editor slot stack, OpenTUI's overlays): closing the top one shows and focuses the one below,
	 * closing a hidden one changes nothing visible. `onCancel` runs when the UI is reset meanwhile
	 * (session switch, reload); the dialog is closed after it.
	 */
	openDialog(component: Component, onCancel?: () => void): DialogHandle;
}

/** An open dialog from `openDialog`. */
export interface DialogHandle {
	/** Close the dialog; later calls do nothing. */
	close(): void;
}

/** The prompt editor, its queues and the interrupt key. */
export interface CommandEditorContext {
	getEditorText(): string;
	/** Replace the prompt editor's text. */
	setEditorText(text: string): void;
	/** Move queued steering/follow-up messages back into the editor. */
	restoreQueuedMessagesToEditor(): number;
	/** Send messages queued while compacting or navigating. */
	flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void>;
	/** Route the interrupt key to `handler` until the returned function restores the previous one. */
	pushEscapeHandler(handler: () => void): () => void;
}

/** Display settings and the chrome that shows session state. */
export interface CommandSettingsContext {
	/** Theme selection and preview. */
	readonly theme: CommandTheme;
	getHideThinkingBlock(): boolean;
	/** The TUI mode in use (it can differ from the saved setting). */
	getTuiMode(): TuiMode;
	/** Switch the TUI mode now. Returns false (no change) while overlays are open. */
	switchTuiMode(mode: TuiMode): boolean;
	/** Apply a setting that /settings just saved; `undefined` for settings without a visible effect. */
	applySettingsChange(effect: SettingsEffect | undefined): void;
	/** Update what shows session state: editor border (thinking level), footer, provider count. */
	refreshChrome(): void;
}

/** Everything a shared command may use; helpers take only the parts they need. */
export interface CommandContext
	extends CommandSessionContext,
		CommandTranscriptContext,
		CommandDialogContext,
		CommandEditorContext,
		CommandSettingsContext {}

/** Theme control (the built-in TUI's theme controller; OpenTUI's ThemeApi). */
export interface CommandTheme {
	/** Current theme setting (a name, or an automatic light/dark setting). */
	getThemeSelection(): string | undefined;
	/** Terminal background detected for automatic themes. */
	getTerminalTheme(): "dark" | "light";
	/** Apply a theme setting. The caller persists it with `settingsManager.setTheme`. */
	setThemeSetting(setting: string): Promise<void>;
	/** Show a theme without persisting it (selector highlight). */
	preview(name: string): void;
	availableThemes(): string[];
}

/** A selector component, the component that receives keys, and optional cleanup on close. */
export interface SelectorHosting {
	component: Component;
	focus: Component;
	dispose?: () => void;
}

/** A parsed command line. */
export interface SharedCommandInvocation {
	/** Trimmed text after `/name `, or undefined when there is none. */
	readonly args: string | undefined;
	/** The full trimmed submitted text. */
	readonly text: string;
}

/** A built-in command implemented once for both frontends. */
export interface SharedCommand {
	readonly name: string;
	readonly acceptsArgs: boolean;
	/** Clear the editor before the handler runs, or after it finishes. */
	readonly clearEditor: "before" | "after";
	/** Not offered in autocomplete. */
	readonly hidden?: boolean;
	run(ctx: CommandContext, invocation: SharedCommandInvocation): void | Promise<void>;
}

/** Markdown theme with the configured code block indent. */
export function commandMarkdownTheme(settingsManager: SettingsManager): MarkdownTheme {
	return { ...getMarkdownTheme(), codeBlockIndent: settingsManager.getCodeBlockIndent() };
}
