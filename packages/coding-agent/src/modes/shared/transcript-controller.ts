/**
 * Transcript controller shared by the built-in TUI and OpenTUI: how session events and stored
 * entries become chat components. The frontends provide a {@link TranscriptHost} — the chat
 * container ({@link TranscriptSink}), the streaming/pending-tool state, display settings, the
 * status indicator and escape stack, and a few frontend hooks — and these functions own the rules:
 * spacing, pending tool lifecycle, custom entries before the streaming message, compaction
 * rebuild plans (and entries already rendered by a boundary compaction), status indicator
 * switching, and the shutdown check when the agent settles.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { type Component, type Container, type MarkdownTheme, Spacer, Text, type TUI } from "@earendil-works/pi-tui";
import { type AgentSession, type AgentSessionEvent, parseSkillBlock } from "../../core/agent-session.ts";
import { type CacheMiss, collectCacheMisses, detectCacheMiss } from "../../core/cache-stats.ts";
import { formatCacheWarmingUsage } from "../../core/cache-warmer.ts";
import type { MarkdownTransformer } from "../../core/extensions/index.ts";
import { createCustomMessage } from "../../core/messages.ts";
import type { SessionEntry, SessionManager, UsageEntry } from "../../core/session-manager.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import { withBuiltInRenderers } from "../../core/tools/renderers/index.ts";
import type { TruncationResult } from "../../core/tools/truncate.ts";
import { AssistantMessageComponent } from "../interactive/components/assistant-message.ts";
import { BashExecutionComponent } from "../interactive/components/bash-execution.ts";
import { BranchSummaryMessageComponent } from "../interactive/components/branch-summary-message.ts";
import { CompactionSummaryMessageComponent } from "../interactive/components/compaction-summary-message.ts";
import { CustomEntryComponent } from "../interactive/components/custom-entry.ts";
import { CustomMessageComponent } from "../interactive/components/custom-message.ts";
import type { MentionLinks } from "../interactive/components/mention-style.ts";
import { SkillInvocationMessageComponent } from "../interactive/components/skill-invocation-message.ts";
import {
	BranchSummaryStatusIndicator,
	CompactionStatusIndicator,
	RetryStatusIndicator,
	type StatusIndicator,
	type StatusIndicatorKind,
} from "../interactive/components/status-indicator.ts";
import { ToolExecutionComponent } from "../interactive/components/tool-execution.ts";
import { UserMessageComponent } from "../interactive/components/user-message.ts";
import {
	assistantFinishError,
	buildRenderSessionItems,
	type CompactionCostNotice,
	finishPendingTools,
	isCompactionCostNotice,
	isCustomSessionEntry,
	isUsageSessionEntry,
	planBoundaryCompaction,
	planCompletedCompaction,
	type RenderSessionItem,
	renderCompactionPlan,
	syncStreamingTools,
} from "../interactive/session-events.ts";
import {
	cacheMissNotice,
	formatCompactionCostNotice,
	retryFailureNotice,
	thinkingDropNotice,
} from "../interactive/session-notices.ts";
import { theme } from "../interactive/theme/theme.ts";
import { projectTrustWarning } from "./notices.ts";

/** The chat part of the transcript (`chatContainer` in the built-in TUI, `ChatList` in OpenTUI). */
export interface TranscriptSink {
	readonly children: readonly Component[];
	addChild(component: Component): void;
	removeChild(component: Component): void;
	/** Insert `component` right before `before`, which is in the sink. */
	insertBefore(component: Component, before: Component): void;
}

/** A pi-tui container as a transcript sink (the built-in TUI's chat container). */
export function containerSink(container: Container): TranscriptSink {
	return {
		get children() {
			return container.children;
		},
		addChild: (component) => container.addChild(component),
		removeChild: (component) => container.removeChild(component),
		insertBefore: (component, before) => {
			container.children.splice(container.children.indexOf(before), 0, component);
		},
	};
}

/** Streaming and tool state of the transcript; a mode holds one (`createTranscriptState`). */
export interface TranscriptState {
	readonly pendingTools: Map<string, ToolExecutionComponent>;
	streamingComponent: AssistantMessageComponent | undefined;
	streamingMessage: AssistantMessage | undefined;
	/** Entries a boundary compaction already rendered; their `entry_appended` is skipped once. */
	readonly entriesRenderedByBoundaryCompaction: Set<string>;
	releaseRetryEscape: (() => void) | undefined;
	releaseCompactionEscape: (() => void) | undefined;
}

export function createTranscriptState(): TranscriptState {
	return {
		pendingTools: new Map(),
		streamingComponent: undefined,
		streamingMessage: undefined,
		entriesRenderedByBoundaryCompaction: new Set(),
		releaseRetryEscape: undefined,
		releaseCompactionEscape: undefined,
	};
}

/** Forget the streaming message and pending tools (the session was replaced). */
export function resetTranscriptStreaming(state: TranscriptState): void {
	state.streamingComponent = undefined;
	state.streamingMessage = undefined;
	state.pendingTools.clear();
}

export interface TranscriptHost {
	readonly chat: TranscriptSink;
	readonly state: TranscriptState;
	/** TUI handed to components that animate or request renders themselves. */
	readonly tui: TUI;
	/** TUI handed to status indicators (OpenTUI: a channel that re-renders only the status line). */
	readonly indicatorTui: TUI;
	readonly session: AgentSession;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;
	hideThinkingBlock(): boolean;
	hiddenThinkingLabel(): string;
	outputPad(): number;
	toolsExpanded(): boolean;
	markdownTheme(): MarkdownTheme;
	markdownTransformers(): MarkdownTransformer[];
	mentionLinks(): MentionLinks;
	/** Clear the transcript before a compaction rebuild. */
	clearTranscript(): void;
	pushEscapeHandler(handler: () => void): () => void;
	showStatusIndicator(indicator: StatusIndicator): void;
	clearStatusIndicator(kind?: StatusIndicatorKind): void;
	activeStatusIndicatorKind(): StatusIndicatorKind | undefined;
	workingVisible(): boolean;
	showWorkingStatusIndicator(): void;
	setTerminalProgress(active: boolean): void;
	updatePendingMessagesDisplay(): void;
	updateTerminalTitle(): void;
	updateEditorBorderColor(): void;
	checkShutdownRequested(): Promise<void>;
	flushCompactionQueue(options: { willRetry?: boolean }): Promise<void>;
	showStatus(message: string): void;
	showError(message: string): void;
	/** Add a replayed user message to the editor history. */
	addToHistory(text: string): void;
	requestRender(): void;
}

// --- Component factory ---------------------------------------------------------------------------

export function createAssistantComponent(
	host: TranscriptHost,
	message: AssistantMessage | undefined,
): AssistantMessageComponent {
	return new AssistantMessageComponent(
		message,
		host.hideThinkingBlock(),
		host.markdownTheme(),
		host.hiddenThinkingLabel(),
		host.outputPad(),
		host.markdownTransformers(),
	);
}

export function createToolComponent(
	host: TranscriptHost,
	toolName: string,
	toolCallId: string,
	args: unknown,
): ToolExecutionComponent {
	const component = new ToolExecutionComponent(
		toolName,
		toolCallId,
		args,
		{
			showImages: host.settingsManager.getShowImages(),
			imageWidthCells: host.settingsManager.getImageWidthCells(),
		},
		withBuiltInRenderers(toolName, host.session.getToolDefinition(toolName)),
		host.tui,
		host.sessionManager.getCwd(),
	);
	component.setExpanded(host.toolsExpanded());
	return component;
}

/** Text content of a user message. */
export function userMessageText(message: Message): string {
	if (message.role !== "user") return "";
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((content): content is Extract<typeof content, { type: "text" }> => content.type === "text")
		.map((content) => content.text)
		.join("");
}

// --- Session events ------------------------------------------------------------------------------

/** Apply a session event to the transcript, status indicator and escape stack. */
export async function handleSessionEvent(host: TranscriptHost, event: AgentSessionEvent): Promise<void> {
	const { chat, state } = host;
	switch (event.type) {
		case "agent_start":
			state.pendingTools.clear();
			// A new run no longer has a retry to cancel (retry success can arrive later).
			state.releaseRetryEscape?.();
			state.releaseRetryEscape = undefined;
			return;

		case "turn_start":
			if (host.settingsManager.getShowTerminalProgress()) host.setTerminalProgress(true);
			if (host.workingVisible()) {
				if (host.activeStatusIndicatorKind() !== "working") host.showWorkingStatusIndicator();
			} else {
				host.clearStatusIndicator();
			}
			break;

		case "queue_update":
			host.updatePendingMessagesDisplay();
			break;

		case "entry_appended":
			handleEntryAppended(host, event.entry);
			break;

		case "session_info_changed":
			host.updateTerminalTitle();
			break;

		case "thinking_level_changed":
			host.updateEditorBorderColor();
			return;

		case "message_start":
			if (event.message.role === "custom") {
				appendMessage(host, event.message);
			} else if (event.message.role === "user") {
				appendMessage(host, event.message);
				host.updatePendingMessagesDisplay();
			} else if (event.message.role === "assistant") {
				state.streamingComponent = createAssistantComponent(host, undefined);
				state.streamingMessage = event.message;
				chat.addChild(state.streamingComponent);
				state.streamingComponent.updateContent(state.streamingMessage, true);
			} else {
				return;
			}
			break;

		case "message_update": {
			const streaming = state.streamingComponent;
			if (!streaming || event.message.role !== "assistant") return;
			state.streamingMessage = event.message;
			streaming.updateContent(event.message, true);
			syncStreamingTools(event.message, state.pendingTools, (content) => {
				const component = createToolComponent(host, content.name, content.id, content.arguments);
				chat.addChild(component);
				return component;
			});
			break;
		}

		case "message_end":
			if (event.message.role === "user") return;
			if (state.streamingComponent && event.message.role === "assistant")
				finishStreamingMessage(host, event.message);
			break;

		case "bash_execution_update":
			// The bash execution callback renders the output.
			return;

		case "tool_execution_start": {
			let component = state.pendingTools.get(event.toolCallId);
			if (!component) {
				component = createToolComponent(host, event.toolName, event.toolCallId, event.args);
				chat.addChild(component);
				state.pendingTools.set(event.toolCallId, component);
			}
			component.markExecutionStarted();
			break;
		}

		case "tool_execution_update": {
			const component = state.pendingTools.get(event.toolCallId);
			if (!component) return;
			component.updateResult({ ...event.partialResult, isError: false }, true);
			break;
		}

		case "tool_execution_end": {
			const component = state.pendingTools.get(event.toolCallId);
			if (!component) return;
			component.updateResult({ ...event.result, isError: event.isError });
			state.pendingTools.delete(event.toolCallId);
			break;
		}

		case "agent_end":
			if (host.settingsManager.getShowTerminalProgress()) host.setTerminalProgress(false);
			host.clearStatusIndicator("working");
			if (state.streamingComponent) {
				chat.removeChild(state.streamingComponent);
				state.streamingComponent = undefined;
				state.streamingMessage = undefined;
			}
			state.pendingTools.clear();
			break;

		case "agent_settled":
			await host.checkShutdownRequested();
			return;

		case "compaction_start":
			if (host.settingsManager.getShowTerminalProgress()) host.setTerminalProgress(true);
			// Keep the editor active; submissions are queued during compaction.
			state.releaseCompactionEscape?.();
			state.releaseCompactionEscape = host.pushEscapeHandler(() => host.session.abortCompaction());
			host.showStatusIndicator(new CompactionStatusIndicator(host.indicatorTui, event.reason));
			break;

		case "compaction_end":
			handleCompactionEnd(host, event);
			break;

		case "auto_retry_start":
			// Escape cancels the retry; consecutive retries replace the handler instead of stacking.
			state.releaseRetryEscape?.();
			state.releaseRetryEscape = host.pushEscapeHandler(() => host.session.abortRetry());
			host.showStatusIndicator(
				new RetryStatusIndicator(host.indicatorTui, event.attempt, event.maxAttempts, event.delayMs),
			);
			break;

		case "auto_retry_end":
			state.releaseRetryEscape?.();
			state.releaseRetryEscape = undefined;
			host.clearStatusIndicator("retry");
			// Only a final failure is reported; a success shows the normal response.
			if (!event.success) host.showError(retryFailureNotice(event.attempt, event.finalError));
			break;

		case "summarization_retry_scheduled":
			host.showError(event.errorMessage);
			host.showStatusIndicator(
				new RetryStatusIndicator(host.indicatorTui, event.attempt, event.maxAttempts, event.delayMs),
			);
			break;

		case "summarization_retry_attempt_start":
			host.clearStatusIndicator("retry");
			host.showStatusIndicator(
				event.source === "branchSummary"
					? new BranchSummaryStatusIndicator(host.indicatorTui)
					: new CompactionStatusIndicator(host.indicatorTui, event.reason),
			);
			break;

		case "summarization_retry_finished":
			host.clearStatusIndicator("retry");
			break;

		default:
			return;
	}
	host.requestRender();
}

function handleEntryAppended(host: TranscriptHost, entry: SessionEntry): void {
	if (host.state.entriesRenderedByBoundaryCompaction.delete(entry.id)) return;
	if (entry.type === "custom") {
		addCustomEntry(host, entry);
	} else if (entry.type === "usage" && entry.kind === "cache_warm") {
		addCacheWarmingUsage(host, entry);
	} else if (entry.type === "custom_message" && entry.display) {
		appendMessage(
			host,
			createCustomMessage(entry.customType, entry.content, entry.display, entry.details, entry.timestamp),
		);
	} else if (entry.type === "compaction") {
		const plan = planBoundaryCompaction(entry, host.sessionManager.buildContextEntries(), () =>
			host.sessionManager.getBranch(),
		);
		if (!plan) return;
		host.clearTranscript();
		renderCompactionPlan(plan, compactionTarget(host));
		for (const entryId of plan.rememberIds) host.state.entriesRenderedByBoundaryCompaction.add(entryId);
	}
}

function compactionTarget(host: TranscriptHost) {
	return {
		entries: (entries: SessionEntry[]) => renderSessionEntries(host, entries),
		message: (message: AgentMessage) => appendMessage(host, message),
		cost: (notice: CompactionCostNotice) => addCompactionCostNotice(host, notice),
	};
}

function handleCompactionEnd(
	host: TranscriptHost,
	event: Extract<AgentSessionEvent, { type: "compaction_end" }>,
): void {
	if (host.settingsManager.getShowTerminalProgress()) host.setTerminalProgress(false);
	host.state.releaseCompactionEscape?.();
	host.state.releaseCompactionEscape = undefined;
	host.clearStatusIndicator("compaction");
	if (event.aborted) {
		if (event.reason === "manual") host.showError("Compaction cancelled");
		else host.showStatus("Auto-compaction cancelled");
	} else if (event.result) {
		const plan = planCompletedCompaction(
			host.sessionManager.buildContextEntries(),
			event.result,
			new Date().toISOString(),
		);
		host.clearTranscript();
		renderCompactionPlan(plan, compactionTarget(host));
	} else if (event.errorMessage) {
		if (event.reason === "manual") {
			host.showError(event.errorMessage);
		} else {
			host.chat.addChild(new Spacer(1));
			host.chat.addChild(new Text(theme.fg("error", event.errorMessage), 1, 0));
		}
	}
	void host.flushCompactionQueue({ willRetry: event.willRetry });
}

function finishStreamingMessage(host: TranscriptHost, message: AssistantMessage): void {
	const { state } = host;
	const component = state.streamingComponent;
	if (!component) return;
	state.streamingMessage = message;
	const errorMessage = assistantFinishError(message, host.session.retryAttempt);
	if (message.stopReason === "aborted") message.errorMessage = errorMessage;
	component.updateContent(message, false);
	finishPendingTools(state.pendingTools, errorMessage);
	if (errorMessage === undefined) {
		maybeShowThinkingDropNotice(host, message);
		maybeShowCacheMissNotice(host, message);
	}
	state.streamingComponent = undefined;
	state.streamingMessage = undefined;
}

// --- Messages and entries ------------------------------------------------------------------------

/** A custom entry with an extension renderer; goes before the streaming message when there is one. */
export function addCustomEntry(host: TranscriptHost, entry: Extract<SessionEntry, { type: "custom" }>): void {
	const renderer = host.session.extensionRunner.getEntryRenderer(entry.customType);
	if (!renderer) return;
	const component = new CustomEntryComponent(entry, renderer);
	component.setExpanded(host.toolsExpanded());
	if (!component.hasContent()) return;
	const streaming = host.state.streamingComponent;
	if (streaming && host.chat.children.includes(streaming)) {
		host.chat.insertBefore(component, streaming);
		return;
	}
	host.chat.addChild(component);
}

/** Append a message. User messages get a spacer unless they are first; summaries always get one. */
export function appendMessage(
	host: TranscriptHost,
	message: AgentMessage,
	options?: { populateHistory?: boolean },
): void {
	const { chat } = host;
	switch (message.role) {
		case "bashExecution": {
			const component = new BashExecutionComponent(message.command, host.tui, message.excludeFromContext);
			if (message.output) component.appendOutput(message.output);
			component.setComplete(
				message.exitCode,
				message.cancelled,
				message.truncated ? ({ truncated: true } as TruncationResult) : undefined,
				message.fullOutputPath,
			);
			chat.addChild(component);
			break;
		}
		case "custom": {
			if (!message.display) break;
			const renderer = host.session.extensionRunner.getMessageRenderer(message.customType);
			const component = new CustomMessageComponent(message, renderer, host.markdownTheme(), host.outputPad());
			component.setExpanded(host.toolsExpanded());
			chat.addChild(component);
			break;
		}
		case "compactionSummary": {
			chat.addChild(new Spacer(1));
			const component = new CompactionSummaryMessageComponent(message, host.markdownTheme());
			component.setExpanded(host.toolsExpanded());
			chat.addChild(component);
			break;
		}
		case "branchSummary": {
			chat.addChild(new Spacer(1));
			const component = new BranchSummaryMessageComponent(message, host.markdownTheme());
			component.setExpanded(host.toolsExpanded());
			chat.addChild(component);
			break;
		}
		case "system":
		case "toolResult":
			// Tool results render inline with their tool calls.
			break;
		case "user": {
			const textContent = userMessageText(message);
			if (!textContent) break;
			if (chat.children.length > 0) chat.addChild(new Spacer(1));
			const userComponent = (text: string) =>
				new UserMessageComponent(
					text,
					host.markdownTheme(),
					host.outputPad(),
					host.markdownTransformers(),
					host.mentionLinks(),
				);
			const skillBlock = parseSkillBlock(textContent);
			if (skillBlock) {
				const component = new SkillInvocationMessageComponent(skillBlock, host.markdownTheme());
				component.setExpanded(host.toolsExpanded());
				chat.addChild(component);
				if (skillBlock.userMessage) {
					chat.addChild(new Spacer(1));
					chat.addChild(userComponent(skillBlock.userMessage));
				}
			} else {
				chat.addChild(userComponent(textContent));
			}
			if (options?.populateHistory) host.addToHistory(textContent);
			break;
		}
		case "assistant":
			chat.addChild(createAssistantComponent(host, message));
			break;
		default: {
			const exhaustive: never = message;
			void exhaustive;
		}
	}
}

/**
 * Render stored items (initial load, rebuilds). Tool calls of finished assistant messages are
 * matched with their results; calls without a result stay pending, aborted or failed ones show the
 * error. Cache misses are re-derived after the assistant messages that paid for them.
 */
export function renderSessionItems(
	host: TranscriptHost,
	items: readonly RenderSessionItem[],
	options: { updateFooter?: boolean; populateHistory?: boolean } = {},
): void {
	const { chat, state } = host;
	state.pendingTools.clear();
	const renderedPendingTools = new Map<string, ToolExecutionComponent>();
	const cacheMisses = host.settingsManager.getShowCacheMissNotices()
		? collectCacheMisses(host.sessionManager.getEntries(), host.session.modelRuntime)
		: new Map<AssistantMessage, CacheMiss>();
	if (options.updateFooter) host.updateEditorBorderColor();

	for (const item of items) {
		if (isCustomSessionEntry(item)) {
			addCustomEntry(host, item);
			continue;
		}
		if (isUsageSessionEntry(item)) {
			addCacheWarmingUsage(host, item);
			continue;
		}
		if (isCompactionCostNotice(item)) {
			addCompactionCostNotice(host, item);
			continue;
		}
		const message = item;
		if (message.role === "assistant") {
			appendMessage(host, message);
			for (const content of message.content) {
				if (content.type !== "toolCall") continue;
				const component = createToolComponent(host, content.name, content.id, content.arguments);
				chat.addChild(component);
				if (message.stopReason === "aborted" || message.stopReason === "error") {
					let text: string;
					if (message.stopReason === "aborted") {
						const retryAttempt = host.session.retryAttempt;
						text =
							retryAttempt > 0
								? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}`
								: "Operation aborted";
					} else {
						text = message.errorMessage || "Error";
					}
					component.updateResult({ content: [{ type: "text", text }], isError: true });
				} else {
					renderedPendingTools.set(content.id, component);
				}
			}
			if (message.stopReason !== "aborted" && message.stopReason !== "error") {
				const miss = cacheMisses.get(message);
				if (miss) addCacheMissNotice(host, miss);
			}
		} else if (message.role === "toolResult") {
			const component = renderedPendingTools.get(message.toolCallId);
			if (component) {
				component.updateResult(message);
				renderedPendingTools.delete(message.toolCallId);
			}
		} else {
			appendMessage(host, message, options);
		}
	}

	for (const [toolCallId, component] of renderedPendingTools) state.pendingTools.set(toolCallId, component);
	host.requestRender();
}

/** Render compaction-aware session entries. */
export function renderSessionEntries(
	host: TranscriptHost,
	entries: SessionEntry[],
	options: { updateFooter?: boolean; populateHistory?: boolean } = {},
): void {
	renderSessionItems(host, buildRenderSessionItems(entries), options);
}

// --- Notices (shown only with `showCacheMissNotices`) ---------------------------------------------

function addNotice(host: TranscriptHost, color: "dim" | "warning", text: string): void {
	host.chat.addChild(new Spacer(1));
	host.chat.addChild(new Text(theme.fg(color, text), 1, 0));
}

export function addCacheWarmingUsage(host: TranscriptHost, entry: UsageEntry): void {
	if (!host.settingsManager.getShowCacheMissNotices()) return;
	addNotice(host, "dim", formatCacheWarmingUsage(entry));
}

/** Billing usage of a compaction or branch summary (derived from the summary, not stored). */
export function addCompactionCostNotice(host: TranscriptHost, notice: CompactionCostNotice): void {
	if (!host.settingsManager.getShowCacheMissNotices()) return;
	addNotice(host, "warning", formatCompactionCostNotice(notice));
}

export function maybeShowThinkingDropNotice(host: TranscriptHost, message: AssistantMessage): void {
	if (!host.settingsManager.getShowCacheMissNotices()) return;
	const notice = thinkingDropNotice(message, () => host.sessionManager.getBranch());
	if (notice) addNotice(host, "warning", notice);
}

/**
 * A significant cache miss paid by a completed assistant message. Entries do not contain the
 * message yet: `message_end` fires before persistence.
 */
export function maybeShowCacheMissNotice(host: TranscriptHost, message: AssistantMessage): void {
	if (!host.settingsManager.getShowCacheMissNotices()) return;
	const miss = detectCacheMiss(host.sessionManager.getEntries(), message, host.session.modelRuntime);
	if (miss) addCacheMissNotice(host, miss);
}

export function addCacheMissNotice(host: TranscriptHost, miss: CacheMiss): void {
	const notice = cacheMissNotice(miss);
	if (notice) addNotice(host, "warning", notice);
}

/**
 * Render the current session branch (startup, session switch, tree navigation), then the
 * untrusted-project warning and how often the session was compacted.
 */
export function renderInitialTranscript(host: TranscriptHost): void {
	renderSessionEntries(host, host.sessionManager.buildContextEntries(), { updateFooter: true, populateHistory: true });
	const warning = projectTrustWarning(host.settingsManager, host.sessionManager.getCwd());
	if (warning) {
		if (host.chat.children.length > 0) host.chat.addChild(new Spacer(1));
		host.chat.addChild(new Text(warning, 1, 0));
	}
	const compactions = host.sessionManager.getEntries().filter((entry) => entry.type === "compaction").length;
	if (compactions > 0) host.showStatus(`Session compacted ${compactions === 1 ? "1 time" : `${compactions} times`}`);
}
