/**
 * The status indicator below the transcript in the built-in TUI: working spinner, compaction,
 * retry and branch-summary indicators, and the idle line that keeps the footer from jumping in
 * regular mode. An editor that embeds the working status (the default editor) shows the indicator
 * in its border instead of the status container.
 */

import type { Container, EditorComponent, TUI } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { WorkingIndicatorOptions } from "../../core/extensions/index.ts";
import type { TranscriptState } from "../shared/transcript-controller.ts";
import { AssistantMessageComponent } from "./components/assistant-message.ts";
import type { CustomEditor } from "./components/custom-editor.ts";
import { keyText } from "./components/keybinding-hints.ts";
import { IdleStatus, type StatusIndicator, WorkingStatusIndicator } from "./components/status-indicator.ts";
import { theme } from "./theme/theme.ts";

const DEFAULT_WORKING_MESSAGE = "Working";
const DEFAULT_HIDDEN_THINKING_LABEL = "Thinking...";

interface WorkingStatusEditor extends EditorComponent {
	readonly embedWorkingStatus: boolean;
	setWorkingStatusIndicator(indicator: StatusIndicator | undefined): void;
}

function isWorkingStatusEditor(editor: EditorComponent): editor is WorkingStatusEditor {
	return (
		"embedWorkingStatus" in editor &&
		editor.embedWorkingStatus === true &&
		"setWorkingStatusIndicator" in editor &&
		typeof editor.setWorkingStatusIndicator === "function"
	);
}

/** What the slot reads from the mode; getters because the session and editor change. */
export interface StatusSlotHost {
	readonly ui: TUI;
	readonly statusContainer: Container;
	readonly chat: Container;
	readonly defaultEditor: CustomEditor;
	readonly transcriptState: TranscriptState;
	editor(): EditorComponent;
	session(): AgentSession;
	/** Regular (main-screen) mode keeps an idle line in place of a cleared indicator. */
	isRegularMode(): boolean;
	/** The terminal-progress setting (OSC 9;4 while a run is active). */
	showTerminalProgress(): boolean;
}

export class StatusSlot {
	private active: StatusIndicator | undefined;
	private embedded = false;
	private readonly idle = new IdleStatus();
	private workingMessage: string | undefined;
	private workingIndicator: WorkingIndicatorOptions | undefined;
	/** Extensions can hide the working indicator; it comes back on the next run or reset. */
	workingVisible = true;
	hiddenThinkingLabel = DEFAULT_HIDDEN_THINKING_LABEL;

	private readonly host: StatusSlotHost;

	constructor(host: StatusSlotHost) {
		this.host = host;
	}

	get activeKind(): StatusIndicator["kind"] | undefined {
		return this.active?.kind;
	}

	/** Put the indicator in the editor border when the editor embeds it; true when it does. */
	private embedInEditor(indicator: StatusIndicator | undefined): boolean {
		this.host.defaultEditor.setWorkingStatusIndicator(undefined);
		const editor = this.host.editor();
		if (!isWorkingStatusEditor(editor)) return false;
		editor.setWorkingStatusIndicator(indicator);
		return true;
	}

	show(indicator: StatusIndicator): void {
		this.active?.dispose();
		this.active = indicator;
		this.embedded = false;
		this.host.statusContainer.clear();
		this.embedInEditor(undefined);
		if (this.embedInEditor(indicator)) {
			this.embedded = true;
			return;
		}
		this.host.statusContainer.addChild(indicator);
	}

	/** Clear the indicator, or only an indicator of `kind`. */
	clear(kind?: StatusIndicator["kind"]): void {
		if (kind && this.active?.kind !== kind) return;
		const cleared = this.active;
		const wasEmbedded = this.embedded;
		cleared?.dispose();
		this.active = undefined;
		this.embedded = false;
		this.host.statusContainer.clear();
		this.embedInEditor(undefined);
		if (cleared && !wasEmbedded && this.host.isRegularMode() && this.host.ui.getClearOnShrink()) {
			this.host.statusContainer.addChild(this.idle);
		}
	}

	/** Clear the idle line when nothing is shown (clear-on-shrink turned off, TUI mode switched). */
	clearIdle(): void {
		if (!this.active) this.host.statusContainer.clear();
	}

	/** Move the indicator to the current editor (after the editor component changed). */
	reattach(): void {
		if (!this.active) return;
		this.host.statusContainer.clear();
		this.embedded = this.embedInEditor(this.active);
		if (!this.embedded) this.host.statusContainer.addChild(this.active);
	}

	invalidate(): void {
		this.active?.invalidate();
	}

	showWorking(): void {
		const editor = this.host.editor();
		const colorFn = isWorkingStatusEditor(editor)
			? (text: string) =>
					(editor.borderColor ?? theme.getThinkingBorderColor(this.host.session().thinkingLevel || "off"))(text)
			: undefined;
		this.show(
			new WorkingStatusIndicator(
				this.host.ui,
				this.workingMessage ?? DEFAULT_WORKING_MESSAGE,
				this.workingIndicator,
				colorFn,
			),
		);
	}

	/**
	 * A run resumed from the session database (the process stopped mid-run) is already in progress when the session
	 * is bound, so no `turn_start` announces it; show the status of a running turn, as `turn_start` would.
	 */
	showResumedRun(): void {
		if (!this.host.session().isStreaming) return;
		if (this.host.showTerminalProgress()) this.host.ui.terminal.setProgress(true);
		if (this.workingVisible && this.active?.kind !== "working") this.showWorking();
		this.host.ui.requestRender();
	}

	setWorkingVisible(visible: boolean): void {
		this.workingVisible = visible;
		if (!visible) {
			this.clear("working");
		} else if (this.host.session().isStreaming && this.active?.kind !== "working") {
			this.showWorking();
		}
		this.host.ui.requestRender();
	}

	setWorkingMessage(message: string | undefined): void {
		this.workingMessage = message;
		if (this.active?.kind === "working") this.active.setMessage(message ?? DEFAULT_WORKING_MESSAGE);
	}

	setWorkingIndicator(options?: WorkingIndicatorOptions): void {
		this.workingIndicator = options;
		if (this.active?.kind === "working") this.active.setIndicator(options);
		this.host.ui.requestRender();
	}

	setHiddenThinkingLabel(label?: string): void {
		this.hiddenThinkingLabel = label ?? DEFAULT_HIDDEN_THINKING_LABEL;
		for (const child of this.host.chat.children) {
			if (child instanceof AssistantMessageComponent) child.setHiddenThinkingLabel(this.hiddenThinkingLabel);
		}
		this.host.transcriptState.streamingComponent?.setHiddenThinkingLabel(this.hiddenThinkingLabel);
		this.host.ui.requestRender();
	}

	/** Undo what extensions set: message, visibility, indicator frames, hidden-thinking label. */
	resetExtensionSettings(): void {
		this.workingMessage = undefined;
		this.workingVisible = true;
		this.setWorkingIndicator();
		if (this.active?.kind === "working") {
			this.active.setMessage(`${DEFAULT_WORKING_MESSAGE} (${keyText("app.interrupt")} to interrupt)`);
		}
		this.setHiddenThinkingLabel();
	}
}
