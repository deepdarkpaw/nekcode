/**
 * Prompt input shared by the built-in TUI and OpenTUI: what happens to submitted editor text that
 * is not a built-in command — `!`/`!!` bash commands, queueing while compacting, steering and
 * follow-up while streaming, and normal submission — plus the pending area (queued messages and
 * bash output deferred while the agent streams) and the compaction queue flush.
 *
 * Each mode supplies a {@link PromptInputHost}. The bash runner, the pending-bash flush and the
 * compaction queueing are host hooks that call the mode's own methods, so a mode (or a test) can
 * still intercept them.
 */

import type { Component, TUI } from "@earendil-works/pi-tui";
import { Spacer, TruncatedText } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { AppKeybinding } from "../../core/keybindings.ts";
import type { SessionManager } from "../../core/session-manager.ts";
import type { TruncationResult } from "../../core/tools/truncate.ts";
import { BashExecutionComponent } from "../interactive/components/bash-execution.ts";
import * as PendingInput from "../interactive/pending-input.ts";
import { theme } from "../interactive/theme/theme.ts";

/** The prompt editor's parts used here (the custom editor when an extension set one). */
export interface PromptEditor {
	getText(): string;
	getExpandedText?(): string;
	setText(text: string): void;
	addToHistory?(text: string): void;
	onSubmit?: (text: string) => void;
}

/** The area under the chat with queued messages and deferred bash output. */
export interface PendingArea {
	readonly children: readonly Component[];
	addChild(component: Component): void;
	removeChild(component: Component): void;
	clear(): void;
}

/** Prompt input state; a mode holds one (`createPromptInputState`). */
export interface PromptInputState {
	/** The running (or just finished) user bash command's output block. */
	bashComponent: BashExecutionComponent | undefined;
	/** Output blocks shown in the pending area while the agent streams; moved to the chat on the next prompt. */
	pendingBash: BashExecutionComponent[];
	/** Messages submitted while compacting, sent when the compaction ends. */
	compactionQueue: PendingInput.CompactionQueuedMessage[];
}

export function createPromptInputState(): PromptInputState {
	return { bashComponent: undefined, pendingBash: [], compactionQueue: [] };
}

export interface PromptInputHost {
	readonly session: AgentSession;
	readonly sessionManager: SessionManager;
	readonly tui: TUI;
	readonly chat: { addChild(component: Component): void };
	readonly pendingArea: PendingArea;
	readonly state: PromptInputState;
	editor(): PromptEditor;
	/** Whether `text` runs an extension command (those run at once, even while compacting). */
	isExtensionCommand(text: string): boolean;
	/** Run a user bash command (the mode's `handleBashCommand`, normally {@link runBashCommand}). */
	runBashCommand(command: string, excludeFromContext: boolean): Promise<void>;
	/** Move deferred bash output to the chat (the mode's method, normally {@link flushPendingBash}). */
	flushPendingBash(): void;
	/** Queue a message for after compaction (the mode's method, normally {@link queueCompactionMessage}). */
	queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
	/** Leave bash mode after a bash command and recolor the editor border. */
	leaveBashMode(): void;
	/** Hand a normal prompt to the waiting input reader, or keep it for the next read. */
	deliverInput(text: string): void;
	/** Redraw the pending area (the mode's method, normally {@link renderPendingArea}). */
	updatePendingMessagesDisplay(): void;
	keyText(action: AppKeybinding): string;
	showStatus(message: string): void;
	showWarning(message: string): void;
	showError(message: string): void;
	requestRender(): void;
}

/** Submitted text that is not a built-in command. */
export async function submitPrompt(host: PromptInputHost, text: string): Promise<void> {
	const editor = host.editor();
	// Bash command: `!` runs with context, `!!` excludes the output from context.
	if (text.startsWith("!")) {
		const isExcluded = text.startsWith("!!");
		const command = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
		if (command) {
			if (host.session.isBashRunning) {
				host.showWarning("A bash command is already running. Press Esc to cancel it first.");
				editor.setText(text);
				return;
			}
			editor.addToHistory?.(text);
			await host.runBashCommand(command, isExcluded);
			host.leaveBashMode();
			return;
		}
	}

	if (await queueWhileBusy(host, text, "steer")) return;

	host.flushPendingBash();
	host.deliverInput(text);
	editor.addToHistory?.(text);
}

/**
 * The follow-up key: while streaming, queue the editor text as a follow-up; while compacting,
 * queue it for after compaction; otherwise submit it like Enter.
 */
export async function submitFollowUp(host: PromptInputHost): Promise<void> {
	const editor = host.editor();
	const text = (editor.getExpandedText?.() ?? editor.getText()).trim();
	if (!text) return;
	if (await queueWhileBusy(host, text, "followUp")) return;
	if (editor.onSubmit) {
		editor.setText("");
		editor.onSubmit(text);
	}
}

/**
 * While compacting, extension commands run at once and other text waits for the compaction;
 * while streaming, the text steers or follows up through `session.prompt` (which also expands
 * prompt templates and runs extension commands). Returns whether the text was handled.
 */
async function queueWhileBusy(host: PromptInputHost, text: string, mode: "steer" | "followUp"): Promise<boolean> {
	const editor = host.editor();
	if (host.session.isCompacting) {
		if (host.isExtensionCommand(text)) {
			editor.addToHistory?.(text);
			editor.setText("");
			await host.session.prompt(text);
		} else {
			host.queueCompactionMessage(text, mode);
		}
		return true;
	}
	if (host.session.isStreaming) {
		editor.addToHistory?.(text);
		editor.setText("");
		await host.session.prompt(text, { streamingBehavior: mode });
		host.updatePendingMessagesDisplay();
		host.requestRender();
		return true;
	}
	return false;
}

/**
 * Run a user bash command. Extensions see it first (`user_bash`) and may answer it or supply the
 * operations; a failing extension handler has already reported its error and the command does
 * not run locally. While the agent streams, the output goes to the pending area.
 */
export async function runBashCommand(
	host: PromptInputHost,
	command: string,
	excludeFromContext = false,
): Promise<void> {
	let eventResult: Awaited<ReturnType<AgentSession["extensionRunner"]["emitUserBash"]>>;
	try {
		eventResult = await host.session.extensionRunner.emitUserBash({
			type: "user_bash",
			command,
			excludeFromContext,
			cwd: host.sessionManager.getCwd(),
		});
	} catch {
		// The extension runner already reported the error. Do not fall back to local execution.
		return;
	}

	const component = new BashExecutionComponent(command, host.tui, excludeFromContext);
	host.state.bashComponent = component;
	if (host.session.isStreaming) {
		host.pendingArea.addChild(component);
		host.state.pendingBash.push(component);
	} else {
		host.chat.addChild(component);
	}

	const truncation = (result: { truncated?: boolean; output: string }) =>
		result.truncated ? ({ truncated: true, content: result.output } as TruncationResult) : undefined;

	if (eventResult?.result) {
		const result = eventResult.result;
		if (result.output) component.appendOutput(result.output);
		component.setComplete(result.exitCode, result.cancelled, truncation(result), result.fullOutputPath);
		host.session.recordBashResult(command, result, { excludeFromContext });
		host.state.bashComponent = undefined;
		host.requestRender();
		return;
	}

	host.requestRender();
	try {
		const result = await host.session.executeBash(
			command,
			(chunk) => {
				if (!host.state.bashComponent) return;
				host.state.bashComponent.appendOutput(chunk);
				host.requestRender();
			},
			{ excludeFromContext, operations: eventResult?.operations },
		);
		host.state.bashComponent?.setComplete(
			result.exitCode,
			result.cancelled,
			truncation(result),
			result.fullOutputPath,
		);
	} catch (error) {
		host.state.bashComponent?.setComplete(undefined, false);
		host.showError(`Bash command failed: ${error instanceof Error ? error.message : "Unknown error"}`);
	}
	host.state.bashComponent = undefined;
	host.requestRender();
}

/** Move deferred bash output from the pending area into the chat. */
export function flushPendingBash(host: PromptInputHost): void {
	for (const component of host.state.pendingBash) {
		host.pendingArea.removeChild(component);
		host.chat.addChild(component);
	}
	host.state.pendingBash = [];
}

/**
 * Redraw the pending area: queued steering/follow-up messages (including those waiting for
 * compaction) with the dequeue hint, then any deferred bash output, which stays visible.
 */
export function renderPendingArea(host: PromptInputHost): void {
	const area = host.pendingArea;
	const bashComponents = area.children.filter((child) => child instanceof BashExecutionComponent);
	area.clear();
	const { steering, followUp } = PendingInput.collectPendingMessages(
		{ steering: host.session.getSteeringMessages(), followUp: host.session.getFollowUpMessages() },
		host.state.compactionQueue,
	);
	if (steering.length > 0 || followUp.length > 0) {
		area.addChild(new Spacer(1));
		for (const message of steering) area.addChild(new TruncatedText(theme.fg("dim", `Steering: ${message}`), 1, 0));
		for (const message of followUp) area.addChild(new TruncatedText(theme.fg("dim", `Follow-up: ${message}`), 1, 0));
		const hint = theme.fg("dim", `↳ ${host.keyText("app.message.dequeue")} to edit all queued messages`);
		area.addChild(new TruncatedText(hint, 1, 0));
	}
	for (const component of bashComponents) area.addChild(component);
	host.requestRender();
}

/** Queue editor text until the running compaction ends. */
export function queueCompactionMessage(host: PromptInputHost, text: string, mode: "steer" | "followUp"): void {
	PendingInput.enqueueCompactionInput(host.state.compactionQueue, { text, mode }, host.editor());
	host.updatePendingMessagesDisplay();
	host.showStatus("Queued message for after compaction");
}

/** Send the messages queued during compaction (see `PendingInput.flushCompactionInput`). */
export function flushCompactionQueue(host: PromptInputHost, options?: { willRetry?: boolean }): Promise<void> {
	return PendingInput.flushCompactionInput(
		{
			getMessages: () => host.state.compactionQueue,
			setMessages: (messages) => {
				host.state.compactionQueue = messages;
			},
			session: host.session,
			isCommand: (text) => host.isExtensionCommand(text),
			changed: () => host.updatePendingMessagesDisplay(),
			failed: (message) => host.showError(message),
		},
		options,
	);
}
