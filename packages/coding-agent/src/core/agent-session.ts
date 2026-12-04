/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
	Agent,
	AgentEvent,
	AgentMessage,
	AgentState,
	AgentTool,
	ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import type { ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import { contentText, getCurrentSystemMessage, normalizeContext, type SystemMessage } from "@earendil-works/pi-ai";
import type {
	AssistantMessage,
	AuthResult,
	ImageContent,
	Model,
	ProviderHeaders,
	TextContent,
	Usage,
} from "@earendil-works/pi-ai/compat";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	isContextOverflow,
	isRecoverableLength,
	modelsAreEqual,
	type RetryCallbacks,
	resetApiProviders,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import {
	CompactionEntry,
	type ContextEdit,
	type EntryDraft,
	type EntryId,
	type Submission,
} from "@earendil-works/pi-durable";
import { getThemeByName, theme } from "../modes/interactive/theme/theme.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { processImage } from "../utils/image-process.ts";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import { generateBugReportSummary } from "./bug-report.ts";
import type { CacheWarmer, CacheWarmingStatus } from "./cache-warmer.ts";
import {
	type CompactionResult,
	type CompactionSummarizer,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	estimateContextTokens,
	estimateProjectedContextTokens,
	estimateTokens,
	generateBranchSummary,
	prepareCompaction,
	resolveCompactionModel,
	resolveCompactionThinkingLevel,
	shouldCompact,
} from "./compaction/index.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "./defaults.ts";
import { DurableEngine } from "./durable/engine.ts";
import { agentMessageEntry, type ConvertToLlm } from "./durable/entries.ts";
import type { DurableHostHooks } from "./durable/hooks.ts";
import { toStrictJson } from "./durable/json.ts";
import { HookedModels, isCustomStreamFunction } from "./durable/models.ts";
import {
	cacheContextIsCurrent,
	emitProviderResponse,
	emitProviderStreamEvent,
	providerRequestSettings,
	transformProviderHeaders,
	transformProviderPayload,
} from "./durable/provider-hooks.ts";
import type { PromptSection } from "./durable/registry.ts";
import { derivedEntryId, plannedContextEdit } from "./durable/session-format.ts";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import {
	type AgentActivityOutcome,
	type BoundaryContextPreview,
	type ContextUsage,
	type ExtensionCommandContextActions,
	type ExtensionErrorListener,
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionUIContext,
	type InputSource,
	type ReplacedSessionContext,
	type ResolvedCommand,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionBoundaryDraft,
	type SessionStartEvent,
	type ShutdownHandler,
	type ToolDefinition,
	type ToolExposure,
	type ToolInfo,
	type TreePreparation,
	type TurnEndEvent,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import { type BeforeAgentStartTrigger, emitSessionShutdownEvent } from "./extensions/runner.ts";
import { findMentions } from "./mentions.ts";
import { type BashExecutionMessage, type CustomMessage, convertToLlm } from "./messages.ts";
import { ModelRegistry } from "./model-registry.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "./resource-loader.ts";
import { exportSessionToJsonl } from "./session-export.ts";
import {
	type BranchSummaryEntry,
	type ContextEditEntry,
	getLatestCompactionEntry,
	type SessionEntry,
	SessionManager,
	type SessionProjection,
} from "./session-manager.ts";
import type { CacheWarmingMode, SettingsManager } from "./settings-manager.ts";
import type { Skill } from "./skills.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { createSyntheticSourceInfo, type SourceInfo } from "./source-info.ts";
import {
	buildSystemPrompt,
	buildSystemPromptSections,
	type NormalizedBuildSystemPromptOptions,
	normalizeBuildSystemPromptOptions,
	renderProjectInstructions,
} from "./system-prompt.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions, DEFAULT_ACTIVE_TOOL_NAMES, type ToolsOptions } from "./tools/index.ts";
import { createReadStateStore, type ReadStateStore } from "./tools/read-state.ts";
import { restoreReadState } from "./tools/read-state-replay.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
import { addUsageToTotals, createUsageTotals } from "./usage-totals.ts";

/** Shared summary inputs; lifecycle/continuation policy stays in the manual and automatic callers. */
interface CompactionRun {
	reason: "manual" | "overflow" | "threshold";
	willRetry: boolean;
	signal: AbortSignal;
	customInstructions?: string;
	state: { fromExtension: boolean; cancelledByExtension: boolean };
}

// ============================================================================
// Skill Block Parsing
// ============================================================================

/**
 * Custom message type of the `<skill>` block an `@skill:name` mention attaches right after the user message. It is
 * hidden (`display: false`): the transcript shows the user's text as typed, and only the model reads the skill.
 */
export const SKILL_MENTION_MESSAGE_TYPE = "skill_mention";

/** Details of a {@link SKILL_MENTION_MESSAGE_TYPE} message. */
export interface SkillMentionDetails {
	name: string;
	location: string;
}

/** Submitted text after expansion, and the hidden messages that follow it. */
interface ExpandedInput {
	text: string;
	after: CustomMessage<SkillMentionDetails>[];
}

/** Queued user input waiting for the next run, with the hidden messages placed right after it. */
interface HeldInput {
	behavior: "steer" | "followUp";
	content: (TextContent | ImageContent)[];
	after: readonly AgentMessage[];
	/** Only deliver after input_queued handlers finish; clearQueue may withdraw it meanwhile. */
	ready: boolean;
}

/** Identity of an idle prompt's admission, retained by queues that await input hooks alongside it. */
interface PromptRunReservation {
	state: "preflight" | "starting" | "running" | "released";
	controller: AbortController;
}

/** A context reader reserved synchronously before input/auth awaits, released when a run takes over. */
interface PromptPreflight {
	run: PromptRunReservation | undefined;
	startsRun: boolean;
	done: Promise<void>;
	release: () => void;
}

/** Parsed skill block from a user message */
export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

/** Event types of pi's agent loop, delivered to `agent.subscribe()` listeners. */
const AGENT_EVENT_TYPES: ReadonlySet<string> = new Set([
	"agent_start",
	"agent_end",
	"turn_start",
	"turn_end",
	"message_start",
	"message_update",
	"message_end",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
]);

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| Exclude<AgentEvent, { type: "agent_end" }>
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
	  }
	| { type: "agent_settled"; outcome: AgentActivityOutcome }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" }
	| { type: "bash_execution_update"; id?: string; delta: string };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

// ============================================================================
// Types
// ============================================================================

function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, prompts, themes, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** Synchronous pi-to-model conversion used by durable message entries. */
	convertToLlm?: ConvertToLlm;
	/** Keeps the prompt cache entry of the last session request warm. */
	cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed"> &
		Partial<Pick<CacheWarmer, "start">>;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/**
	 * Whether the initial tools come from the `defaultTools` setting. When true, a resumed session replaces them with
	 * the loadout its transcript records, and reload activates only new entries in defaultTools.
	 */
	usesDefaultTools?: boolean;
	/** Optional allowlist of tool names. When provided, only these tool names are exposed. */
	allowedToolNames?: string[];
	/** Optional denylist of tool names. When provided, these tool names are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
	/** Whether an interrupted durable run should resume when this session opens. Defaults to true for SDK callers. */
	resumeInterruptedWork?: boolean;
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

export type QueuedInputDisposition = "handled" | "queued";
export type PromptDisposition = QueuedInputDisposition | "started";

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to dispatch extension commands and expand skill commands and prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/** Internal hook used by RPC mode to observe how an accepted prompt was dispatched. Not called if the prompt is rejected. */
	preflightResult?: (disposition: PromptDisposition) => void;
}

/** Options for model/thinking mutations. */
export interface ModelMutationOptions {
	/** Persist the new value to global defaults. Defaults to session-only. */
	persist?: boolean;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

/** Identity of a custom message across its in-memory and stored copies. */
function customMessageKey(message: CustomMessage): string {
	return `${message.customType}\u0000${JSON.stringify(message.content)}`;
}

function _estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

// ============================================================================
// AgentSession Class
// ============================================================================

export class AgentSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;
	/**
	 * Durable engine, opened asynchronously because construction remains API-compatible and synchronous. A stored
	 * session opens it at construction to handle interrupted work; a new session opens it on first use, so a session
	 * nobody wrote to leaves no file behind (as the JSONL format did).
	 */
	private _enginePromise?: Promise<DurableEngine>;
	private _engine?: DurableEngine;
	/** CLI sessions discard work left by a prior process; SDK callers retain durable recovery by default. */
	private readonly _resumeInterruptedWork: boolean;
	/** Deliveries started by void extension APIs (`pi.sendMessage`, `pi.sendUserMessage`) that idle waits must await. */
	private readonly _pendingDeliveries = new Set<Promise<unknown>>();
	/** Admission of those deliveries (written, or submitted); extension binding awaits these, not whole runs. */
	private readonly _pendingAdmissions = new Set<Promise<unknown>>();
	private _disposed = false;
	private _disposePromise?: Promise<void>;
	/** Subscribers of `agent.subscribe()`; see the constructor. */
	private readonly _agentListeners = new Set<(event: AgentEvent, signal: AbortSignal) => Promise<void> | void>();
	/** The opened engine once its interrupted work resumed (see `_engineOrThrow`). */
	private _engineReady?: Promise<DurableEngine>;
	/** A manual compaction resumed after reopening; idle waits include it. */
	private _resumedCompaction?: Promise<void>;
	/** One compact-and-retry per input, as in pi; reset when a user message starts or an answer succeeds. */
	private _overflowRecoveryAttempted = false;
	/** Session entry of each projected message, for recovery omissions. */
	private _entryIdsByMessage = new WeakMap<object, string>();
	/** Tool results of the run's last tool round, for recovery omissions. */
	private _lastToolResults: AgentMessage[] = [];
	private _cachedMessages: AgentMessage[];
	/**
	 * Entries announced before their committed records reached the cursor: host appends it announced itself, and
	 * entries still unwritten when the session was bound. The cursor skips each once and forgets it.
	 */
	private readonly _announcedSessionEntryIds = new Set<string>();
	private _knownSessionEntryPosition = 0;
	private _knownSessionId = "";
	private _finalizedContextVersion = -1;
	/** The last rendered project instructions and the files they were rendered from. */
	private _projectInstructions?: { files: { path: string; content: string }[]; text: string | undefined };
	/** The one valid context usage: of which manager, at which tree revision, for which context window. */
	private _contextUsageCache?: {
		manager: SessionManager;
		revision: number;
		contextWindow: number;
		usage: ContextUsage;
	};
	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	private _eventListeners: AgentSessionEventListener[] = [];
	private _isAgentRunActive = false;
	private readonly _promptPreflights = new Set<PromptPreflight>();
	private _promptRunReservation?: PromptRunReservation;
	private _reloadReservation?: object;
	/** Set by `abort()` during a run; the run then settles `aborted` and later submissions wait for that settlement. */
	private _agentRunAbortRequested = false;
	private _isEmittingAgentSettled = false;
	/** Submissions made while a run was being cancelled or settled; started in order after `agent_settled`. */
	private readonly _deferredSettledActions: Array<{ action: () => Promise<void>; messageRole: "user" | "custom" }> =
		[];
	private _deferredDrain?: Promise<void>;
	/** One opted-in command may leave the drain to perform session-level work. */
	private _postSettlementCommandPending = false;
	/**
	 * The durable run ended and its settlement (`agent_before_settle`, then `agent_settled` or a continuation) is
	 * pending. Like pi's loop between `agent_end` and settlement, messages sent meanwhile are held, not placed.
	 */
	private _runEnded = false;
	/** Custom messages sent without a turn trigger while the run was settling; written at settlement. */
	private _pendingCustomMessages: CustomMessage[] = [];
	/** User inputs queued while the run was settling; they join a continuation, else wait for the next prompt. */
	private _heldInputs: HeldInput[] = [];
	/** Resolved when the active run settled. */
	private _settledWaiters: Array<() => void> = [];
	/**
	 * From the durable run's end until `agent_settled` was emitted and the submissions it deferred ran. `isIdle` is
	 * already true while settled handlers run, as in pi; callers waiting for the run wait for this too.
	 */
	private _settling = false;

	/** Tracks pending steering messages for UI display. Removed when delivered. */
	private _steeringMessages: string[] = [];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	private _followUpMessages: string[] = [];
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];
	/**
	 * Custom messages sent with `triggerTurn` while a run is being prepared; they join that run instead of starting
	 * another. Undefined when no run is being prepared.
	 */
	private _startingRunMessages: CustomMessage[] | undefined;

	// Compaction state
	private _compactionAbortController: AbortController | undefined = undefined;
	private _autoCompactionAbortController: AbortController | undefined = undefined;

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	/** Set while durable waits to retry a failed request; `abortRetry()` cancels the retry. */
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	/** `abortRetry()` or `abort()` cancelled a pending retry; the run's retry end reports "Retry cancelled". */
	private _retryCancelled = false;
	/**
	 * Durable asks `afterResponse` before it commits the answer, so the answer's `message_start` may not have been
	 * delivered yet. The hook then emits it first, as pi does, and the stream skips its own.
	 */
	private _assistantStartedByHook = false;
	private _assistantStreaming = false;
	/**
	 * Extension `agent_start`/`turn_start` handlers that already ran before durable prepared the request they announce
	 * (when the host starts a run, and after a tool round), so a loadout they change applies to that request, as in pi.
	 * The stream's matching events then go to listeners only.
	 */
	private _earlyAgentStart = false;
	private _earlyTurnStarts = 0;
	/** Custom messages the host appended and announced itself; the stream's events for them are skipped once. */
	private _hostAnnouncedCustom: string[] = [];

	// Bash execution state
	private readonly _bashAbortControllers = new Set<AbortController>();
	private _pendingBashMessages: BashExecutionMessage[] = [];

	// Extension system
	private _extensionRunner!: ExtensionRunner;
	private _turnIndex = 0;

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	private _initialActiveToolNames?: string[];
	private _usesDefaultTools: boolean;
	/** Restored loadout tools waiting for background registration, until the next run or a replacement loadout. */
	private _pendingToolNames = new Set<string>();
	/** Only replacing this restored loadout cancels pending tool registration. */
	private _restoredToolNames = new Set<string>();
	private _allowedToolNames?: Set<string>;
	private _excludedToolNames?: Set<string>;
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _sessionStartEvent: SessionStartEvent;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionMode: ExtensionMode = "print";
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionAbortHandler?: () => void;
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;

	private _modelRuntime: ModelRuntime;
	private _convertToLlm?: ConvertToLlm;
	private _durableModels?: HookedModels;
	private _durableSignal?: AbortSignal;
	private _cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed"> &
		Partial<Pick<CacheWarmer, "start">>;

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	private _baseSystemPromptOptions!: NormalizedBuildSystemPromptOptions;
	/** Prompt options after before_agent_start mutations for the active run. */
	private _runSystemPromptOptions?: NormalizedBuildSystemPromptOptions;

	/** Read state shared by this session's read, write, and edit tools. */
	private readonly _readState: ReadStateStore = createReadStateStore();
	/** Latest compaction on the branch that the read state was rebuilt from or reset for. */
	private _readStateCompactionId?: string;
	/** Replays the current branch before startup handlers or durable recovery can execute tools. */
	private _readStateReady = Promise.resolve();

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		this.settingsManager = config.settingsManager;
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._modelRuntime = config.modelRuntime;
		this._convertToLlm = config.convertToLlm;
		this._cacheWarmer = config.cacheWarmer;
		this._resumeInterruptedWork = config.resumeInterruptedWork ?? true;
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = (entry) => this._announceEntry(entry);
		}
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._usesDefaultTools = config.usesDefaultTools ?? false;
		this._allowedToolNames = config.allowedToolNames ? new Set(config.allowedToolNames) : undefined;
		this._excludedToolNames = config.excludedToolNames ? new Set(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };
		// Keep asynchronous construction errors on the readiness promise until the caller awaits it.
		this._restoreReadStateFromBranch().catch(() => {});

		this._cachedMessages = this.sessionManager.buildSessionContext().messages;
		this._knownSessionId = this.sessionManager.getSessionId();
		this._bindSessionEntryCursor();
		this._buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
		// The SDK always passes the default tools, so sessions that use them restore the loadout their transcript
		// records (tools loaded by tool_search, for example); explicit tool options win over the transcript.
		if (this._usesDefaultTools || this._initialActiveToolNames === undefined) this._restoreToolsFromTranscript();
		const sessionFile = this.sessionManager.getSessionFile();
		// Existing sessions open at once: CLI cancels interrupted work; SDK recovery waits for extension binding.
		if (sessionFile === undefined || existsSync(sessionFile)) {
			this._enginePromise = this._openDurableEngine();
			this._enginePromise.catch(() => {});
		}
		this.agent.waitForIdle = () => this.waitForIdle();
		this.agent.abort = () => {
			void this.abort();
		};
		// `agent` holds state only; its loop never runs. Its subscribers get the durable run's loop events and are awaited
		// per event, as pi's loop awaited them (print and RPC modes use this for stdout backpressure).
		this.agent.subscribe = (listener) => {
			this._agentListeners.add(listener);
			return () => this._agentListeners.delete(listener);
		};
	}

	private async _openDurableEngine(): Promise<DurableEngine> {
		const report = (error: unknown): void => {
			this._extensionRunner.emitError({
				extensionPath: "<durable>",
				event: "durable",
				error: error instanceof Error ? error.message : String(error),
			});
		};
		const hooks: DurableHostHooks = {
			convertToLlm: this._convertToLlm,
			beforeCompact: async (request) => {
				const result = await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation: request.preparation,
					branchEntries: this.sessionManager.getBranch(),
					...(request.customInstructions === undefined ? {} : { customInstructions: request.customInstructions }),
					reason: request.reason,
					willRetry: request.reason === "overflow",
					signal: request.signal,
				});
				if (result?.cancel === true) return { cancel: true };
				return result?.compaction === undefined ? undefined : { compaction: result.compaction };
			},
			context: async (messages, signal) => {
				this._durableSignal = signal;
				// A boundary hook can commit a compaction before its events are delivered.
				await this._syncFinalizedContext();
				const transformed = await this._extensionRunner.emitContext(messages);
				return this._withProjectInstructions(this._projectForcedPrompt(transformed));
			},
			toolCall: async (event) => {
				if (!this._extensionRunner.hasHandlers("tool_call")) return undefined;
				return await this._extensionRunner.emitToolCall({ type: "tool_call", ...event });
			},
			toolResult: async (event) => {
				const hookResult = this._extensionRunner.hasHandlers("tool_result")
					? await this._extensionRunner.emitToolResult({ type: "tool_result", ...event })
					: undefined;
				const content = hookResult?.content ?? event.content;
				// Runs after the extension hook so images injected or replaced by extensions are normalized too.
				const resizeOptions = this.model?.inputLimits?.images?.resize;
				const normalizedContent = await normalizeToolResultImages(content, {
					autoResizeImages: this.settingsManager.getImageAutoResize(),
					...(resizeOptions ? { resizeOptions } : {}),
				});
				if (hookResult === undefined && normalizedContent === content) return undefined;
				return { ...hookResult, content: normalizedContent };
			},
			afterResponse: async ({ message }) => {
				// May rerun after a crash before the answer commit (the request is resent).
				if (!this._assistantStreaming) {
					this._assistantStartedByHook = true;
					await this._extensionRunner.emit({ type: "message_start", message });
					this._emit({ type: "message_start", message });
				}
				const replacement = await this._extensionRunner.emitMessageEnd({ type: "message_end", message });
				if (replacement === undefined) return undefined;
				// Untyped extensions can replace a message without content; normalize at ingestion.
				const content = (replacement as AssistantMessage).content;
				return {
					message: { ...(replacement as AssistantMessage), content: Array.isArray(content) ? content : [] },
				};
			},
			onYield: async ({ message, entryId }) => {
				// Durable invokes onYield after the answer commit. The handlers may rerun after a crash before the decision
				// commit; their pinned result applies once. agent_before_settle runs after agent_end, at settlement (see
				// _settleRun).
				await this.sessionManager.refresh();
				const boundary = await this._emitTurnEndBoundary({
					type: "turn_end",
					turnIndex: this._turnIndex,
					message,
					toolResults: [],
					messageEntryId: derivedEntryId(entryId),
					toolResultEntryIds: [],
					outcome: "completed",
				});
				// Pi continues only when the context with the committed entries ends in a non-assistant message.
				const continues = boundary.continue && this._boundaryContext(boundary.entries).canContinue;
				if (boundary.continue && !continues) this._reportInvalidBoundaryContinuation("turn_end");
				return {
					...(continues ? { continue: true } : {}),
					entries: this._durableBoundaryEntries(boundary.entries),
				};
			},
			// Pi compacts before a run's next turn when the context passed the threshold.
			beforeTurn: async () => {
				await this._compactBeforeNextTurn();
			},
			afterTools: async ({ assistant, results, message, toolResults }) => {
				const boundary = await this._emitTurnEndBoundary({
					type: "turn_end",
					turnIndex: this._turnIndex,
					message,
					toolResults: [...toolResults],
					messageEntryId: derivedEntryId(assistant),
					toolResultEntryIds: results.map(derivedEntryId),
					outcome: "completed",
				});
				// The run continues with another request unless every call asked to terminate. Its turn_start handlers run
				// now, before durable prepares it.
				const terminated = toolResults.map(
					(result) => this._engine?.takeResultTerminate(result.toolCallId) === true,
				);
				if (!terminated.every(Boolean)) {
					this._earlyTurnStarts++;
					await this._emitExtensionTurnStart();
				}
				return { entries: this._durableBoundaryEntries(boundary.entries) };
			},
		};
		const models = new HookedModels(this._modelRuntime, {
			transformPayload: (payload) => transformProviderPayload(this._extensionRunner, payload),
			transformHeaders: (headers, model) =>
				transformProviderHeaders(this._extensionRunner, this.settingsManager, model, headers),
			afterResponse: (response) => emitProviderResponse(this._extensionRunner, response),
			streamEvent: (data, model) => emitProviderStreamEvent(this._extensionRunner, data, model),
			requestOptions: (_model): ModelsSimpleStreamOptions => ({
				sessionId: this.sessionId,
				// Pi's loop passed the agent's transport; the settings UI and SDK users set `agent.transport`.
				transport: this.agent.transport,
				...providerRequestSettings(this.settingsManager),
				...this.settingsManager.getThinkingBudgets(),
			}),
			beforeStream: (model, context, options) => {
				if (this._cacheWarmer?.start === undefined) return;
				this._cacheWarmer.start(
					{ model, context, options },
					cacheContextIsCurrent(() => this.agent.state, model),
				);
			},
		});
		models.setFallbackModel(this.model);
		// An Agent built with its own streamFn streamed every request through it in pi; requests keep doing so.
		models.setStreamFunction(() =>
			isCustomStreamFunction(this.agent.streamFunction, streamSimple) ? this.agent.streamFunction : undefined,
		);
		this._durableModels = models;
		const store = this.sessionManager.durableStore();
		await this.sessionManager.refresh();
		const selectedLeaf = this.sessionManager.getLeafId();
		const selected = selectedLeaf === null ? undefined : this.sessionManager.durablePositionOf(selectedLeaf);
		if (selectedLeaf !== null && !selected)
			throw new Error(`Selected session entry ${selectedLeaf} has no durable position`);
		const engine = await DurableEngine.open({
			path: this.sessionManager.getSessionFile(),
			store,
			conversationId: selected?.conversationId,
			models,
			settingsManager: this.settingsManager,
			tools: this.getActiveToolNames().flatMap((name) => {
				const tool = this._toolRegistry.get(name);
				return tool ? [tool] : [];
			}),
			model: this.model,
			thinkingLevel: this.thinkingLevel,
			// Pi's automatic compaction runs in this session (post-run, pre-prompt, before a run's next request).
			autoCompaction: false,
			// Keep scheduling paused until startup cancellation or SDK recovery after session_start.
			resume: false,
			hooks,
			// A configured compaction.model follows this session's auth rules for summaries (see _getCompactionSummarizer).
			compactionAuth: async (model, signal) => {
				await this._getSummarizationRequestAuth(model, signal);
			},
			onReport: report,
		});
		if (!this._resumeInterruptedWork) {
			try {
				// Finish cancellation before host event handlers can request a continuation or new input is admitted.
				await engine.discardInterruptedWork();
				await this._readStateReady;
				await this._syncFinalizedContext();
			} catch (error) {
				await engine.close();
				throw error;
			}
		}
		this._engine = engine;
		engine.subscribe((event) => this._handleDurableEvent(event));
		return engine;
	}

	/** Wait for transcript restoration and CLI startup cancellation, without resuming interrupted work. */
	async waitForReadState(): Promise<void> {
		await this._readStateReady;
		if (!this._resumeInterruptedWork) await this._enginePromise;
	}

	/** Rebuild from the current branch, after any earlier restoration has finished. */
	private _restoreReadStateFromBranch(): Promise<void> {
		const branch = this.sessionManager.getBranch();
		this._readStateCompactionId = getLatestCompactionEntry(branch)?.id;
		this._readStateReady = this._readStateReady.then(() => restoreReadState(this._readState, branch, this._cwd));
		return this._readStateReady;
	}

	/** Start scheduling; only SDK sessions that allow recovery resume the host's pending work. */
	private async _resumeEngine(engine: DurableEngine): Promise<DurableEngine> {
		await this._readStateReady;
		engine.resume();
		if (this._resumeInterruptedWork) {
			await this._resumeSettlement(engine);
			await this._resumeManualCompaction(engine);
		}
		return engine;
	}

	/**
	 * A reopened session whose last run ended but did not finish settling (a crash during `agent_before_settle`)
	 * settles it now; a run still in flight settles when it ends.
	 */
	private async _resumeSettlement(engine: DurableEngine): Promise<void> {
		const state = await engine.settlementState();
		// A run resumed from the database is already active; its end settles it as usual.
		if (!state.idle) this._isAgentRunActive = true;
		if (!state.pending || !state.idle) return;
		this._isAgentRunActive = true;
		this._runEnded = true;
		this._settling = true;
		void this._settleRun("completed").catch((error: unknown) => this._reportSettlementError(error));
	}

	/**
	 * The engine, opened and prepared. The first use either resumes interrupted work or discards it according to the
	 * session's startup policy, after session_start has restored extension state.
	 */
	private _engineOrThrow(): Promise<DurableEngine> {
		if (this._engineReady !== undefined) return this._engineReady;
		if (this._disposed) return Promise.reject(new Error("AgentSession is disposed"));
		this._enginePromise ??= this._openDurableEngine();
		this._engineReady = this._enginePromise.then((engine) => this._resumeEngine(engine));
		return this._engineReady;
	}

	/**
	 * Track a delivery started by a void extension API. `admission` settles once the delivery was written or submitted;
	 * idle waits await the whole delivery, extension binding only its admission.
	 */
	private _trackDelivery(delivery: Promise<unknown>, event: string, admission?: Promise<unknown>): void {
		const runner = this._extensionRunner;
		const tracked = delivery.catch((error: unknown) => {
			runner.emitError({
				extensionPath: "<runtime>",
				event,
				error: error instanceof Error ? error.message : String(error),
			});
		});
		const admitted = admission === undefined ? tracked : Promise.race([admission, tracked]);
		this._pendingDeliveries.add(tracked);
		this._pendingAdmissions.add(admitted);
		void tracked.finally(() => this._pendingDeliveries.delete(tracked));
		void admitted.finally(() => this._pendingAdmissions.delete(admitted));
	}

	/** Wait for every tracked delivery, including deliveries started while waiting. */
	private async _settleDeliveries(): Promise<void> {
		while (this._pendingDeliveries.size > 0) await Promise.all([...this._pendingDeliveries]);
	}

	/** Wait until every tracked delivery was written or submitted. */
	private async _settleAdmissions(): Promise<void> {
		while (this._pendingAdmissions.size > 0) await Promise.all([...this._pendingAdmissions]);
	}

	/**
	 * Defer a submission made while the run is being cancelled or while `agent_settled` is being emitted; it starts after
	 * the settlement, in submission order. Awaiting the settlement here would deadlock a submission made by an awaited
	 * event handler.
	 */
	private _deferUntilAgentSettled(action: () => Promise<void>, messageRole: "user" | "custom"): boolean {
		if (!this._isEmittingAgentSettled && !(this._isAgentRunActive && this._agentRunAbortRequested)) return false;
		this._deferredSettledActions.push({ action, messageRole });
		return true;
	}

	/**
	 * Start the deferred submissions, outside the durable event delivery that announced the settlement. Returns the drain
	 * this call started, or `undefined` when there was nothing to start or a drain was already running.
	 */
	private _drainDeferredSettledActions(): Promise<void> | undefined {
		if (this._deferredDrain !== undefined || this._deferredSettledActions.length === 0) return undefined;
		this._deferredDrain = (async () => {
			await Promise.resolve();
			while (this._deferredSettledActions.length > 0) {
				const deferred = this._deferredSettledActions.shift()!;
				try {
					await deferred.action();
				} catch (error) {
					// Already accepted submissions cannot reject the interrupted run's prompt.
					this._extensionRunner.emitError({
						extensionPath: "<runtime>",
						event: deferred.messageRole === "user" ? "send_user_message" : "send_message",
						error: error instanceof Error ? error.message : String(error),
						stack: error instanceof Error ? error.stack : undefined,
					});
				}
			}
		})().finally(() => {
			this._deferredDrain = undefined;
		});
		return this._deferredDrain;
	}

	private _applyBoundaryDrafts(manager: SessionManager, drafts: readonly SessionBoundaryDraft[]): void {
		for (const draft of drafts) {
			switch (draft.type) {
				case "custom":
					manager.appendCustomEntry(draft.customType, draft.data);
					break;
				case "custom_message":
					manager.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
					break;
				case "context_edit":
					manager.appendContextEdit(draft.targetId, draft.replacement);
					break;
				case "compaction": {
					const projection = manager.buildSessionProjection();
					const tokensBefore = estimateProjectedContextTokens(projection, manager.getBranch()).tokens;
					manager.appendCompaction(
						draft.summary,
						draft.firstKeptEntryId,
						tokensBefore,
						draft.details,
						true,
						draft.usage,
					);
					break;
				}
			}
		}
	}

	/**
	 * Pi dispatches turn_end for a failed or aborted answer too; durable asks no hook for it, so the host runs the
	 * boundary here and appends its entries after the answer. A continuation is ignored, as in pi's loop.
	 */
	private async _dispatchFailedTurnEnd(message: AssistantMessage, outcome: "error" | "aborted"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("turn_end")) return;
		const messageEntryId = this._findAnswerEntryId(message);
		if (messageEntryId === undefined) {
			this._extensionRunner.emitError({
				extensionPath: "<boundary>",
				event: "turn_end",
				error: "turn_end could not resolve the persisted assistant entry ID",
			});
			return;
		}
		const boundary = await this._extensionRunner.emitBoundary(
			{
				type: "turn_end",
				turnIndex: this._turnIndex,
				message,
				toolResults: [],
				messageEntryId,
				toolResultEntryIds: [],
				outcome,
			},
			(entries) => this._boundaryContext(entries),
		);
		this._applyBoundaryDrafts(this.sessionManager, boundary.entries);
		await this.sessionManager.flush();
	}

	/** Session entry of a committed answer: the newest assistant message entry with its timestamp. */
	private _findAnswerEntryId(message: AssistantMessage): string | undefined {
		const branch = this.sessionManager.getBranch();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index]!;
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			if (entry.message.timestamp === message.timestamp) return entry.id;
		}
		return undefined;
	}

	private _reportInvalidBoundaryContinuation(event: "turn_end" | "agent_before_settle"): void {
		this._extensionRunner.emitError({
			extensionPath: "<boundary>",
			event,
			error: `${event} requested continuation without runnable model context`,
		});
	}

	/** Dispatch a completed turn's `turn_end`; without handlers nothing is previewed and nothing changes. */
	private async _emitTurnEndBoundary(
		event: Omit<TurnEndEvent, "entries" | "continue" | "context">,
	): Promise<{ entries: SessionBoundaryDraft[]; continue: boolean }> {
		if (!this._extensionRunner.hasHandlers("turn_end")) return { entries: [], continue: false };
		return await this._extensionRunner.emitBoundary(event, (entries) => this._boundaryContext(entries));
	}

	private _boundaryContext(
		entries: SessionBoundaryDraft[] = [],
		boundary: "turn_end" | "agent_before_settle" = "turn_end",
	): BoundaryContextPreview {
		const queuedCustom = this.agent.peekQueuedMessages();
		// During a run, queued user input waits in durable's inbox; while settling it is held here.
		const queuedInputs: AgentMessage[] =
			boundary === "turn_end"
				? [...this._steeringMessages, ...this._followUpMessages].map((text) => ({
						role: "user",
						content: text,
						timestamp: Date.now(),
					}))
				: this._heldInputs.flatMap((input): AgentMessage[] => [
						{ role: "user", content: input.content, timestamp: Date.now() },
						...input.after,
					]);
		const pendingMessages: AgentMessage[] = [...queuedInputs, ...queuedCustom, ...this._pendingCustomMessages];
		const hasQueued = queuedInputs.length > 0 || queuedCustom.length > 0;
		const header = this.sessionManager.getHeader();
		let contextEntries: BoundaryContextPreview["contextEntries"] = [];
		let contextMessages: AgentMessage[] = this.messages;
		if (header !== undefined && header !== null) {
			// Without drafts the preview is the current branch itself: no temporary manager is needed.
			let projection: SessionProjection;
			if (entries.length === 0) projection = this.sessionManager.buildSessionProjection();
			else {
				const preview = SessionManager.inMemory(this._cwd, undefined, [header, ...this.sessionManager.getBranch()]);
				this._applyBoundaryDrafts(preview, entries);
				projection = preview.buildSessionProjection();
			}
			contextEntries = projection.entries;
			contextMessages = projection.messages;
		}
		const llmMessages = convertToLlm(contextMessages);
		const finalRole = llmMessages.at(-1)?.role;
		const hasNonSystemContext = llmMessages.some((message) => message.role !== "system");
		const contextCanContinue = hasNonSystemContext && finalRole !== "assistant";
		return {
			contextEntries,
			contextMessages,
			llmMessages,
			pendingMessages,
			canContinue:
				contextCanContinue ||
				this._pendingCustomMessages.length > 0 ||
				(boundary === "turn_end" ? hasQueued : finalRole === "assistant" && hasQueued),
		};
	}

	private _durableBoundaryEntries(drafts: readonly SessionBoundaryDraft[]): EntryDraft[] {
		return drafts.flatMap((draft): EntryDraft[] => {
			if (draft.type === "custom") {
				return [
					{
						kind: "nek.custom",
						data: { customType: draft.customType, data: toStrictJson(draft.data) },
					},
				];
			}
			if (draft.type === "custom_message") {
				const message: AgentMessage = {
					role: "custom",
					customType: draft.customType,
					content: draft.content,
					display: draft.display,
					details: draft.details,
					timestamp: Date.now(),
				};
				return [agentMessageEntry(message, convertToLlm)];
			}
			if (draft.type === "context_edit") {
				const edit = this._durableContextEdit(draft.targetId, draft.replacement);
				return [
					{
						kind: "nek.context_edit",
						data: { targetId: draft.targetId, replacement: toStrictJson(draft.replacement) },
						...(edit === undefined ? {} : { edits: [edit] }),
					},
				];
			}
			const summaryMessage = {
				role: "user" as const,
				content: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${draft.summary}\n</summary>`,
				timestamp: Date.now(),
			};
			// As a pi compaction: the path from the first kept entry on, minus its system messages; nothing when that entry
			// is not on the path.
			const path = this.sessionManager.getBranch();
			const firstKept =
				draft.firstKeptEntryId === null ? -1 : path.findIndex((e) => e.id === draft.firstKeptEntryId);
			const head = firstKept < 0 ? undefined : this.sessionManager.durableIdOf(path[firstKept]!.id);
			const edits: ContextEdit[] = (head === undefined ? [] : path.slice(firstKept)).flatMap((entry) => {
				if (entry.type !== "message" || entry.message.role !== "system") return [];
				const target = this.sessionManager.durableIdOf(entry.id);
				return target === undefined ? [] : [{ target: target as EntryId, action: "omit" as const }];
			});
			return [
				{
					kind: CompactionEntry.kind,
					model: convertToLlm([summaryMessage]),
					data: {
						reason: "manual",
						...(draft.details === undefined ? {} : { details: toStrictJson(draft.details) }),
					},
					head: head === undefined ? "self" : (head as EntryId),
					...(edits.length === 0 ? {} : { edits }),
				},
			];
		});
	}

	/** The durable edit of a boundary context edit, its target resolved to its durable entry; none when unknown. */
	private _durableContextEdit(
		targetId: string,
		replacement: ContextEditEntry["replacement"],
	): ContextEdit | undefined {
		const entry: ContextEditEntry = {
			type: "context_edit",
			id: "",
			parentId: null,
			timestamp: new Date().toISOString(),
			targetId,
			replacement,
		};
		const edit = plannedContextEdit(entry, this.sessionManager, convertToLlm);
		const target = this.sessionManager.durableIdOf(targetId);
		if (edit === undefined || target === undefined) return undefined;
		return edit.action === "omit"
			? { target: target as EntryId, action: "omit" }
			: { target: target as EntryId, action: "replace", messages: edit.messages };
	}

	private async _handleDurableEvent(event: AgentSessionEvent): Promise<void> {
		if (event.type === "agent_start") {
			this._isAgentRunActive = true;
			this._runEnded = false;
		}
		// From the durable run's end until settlement, messages sent by agent_end handlers are held (see _runEnded).
		if (event.type === "agent_end") {
			this._runEnded = true;
			this._settling = true;
			this._earlyTurnStarts = 0;
		}
		if (event.type === "agent_settled") {
			await this._settleRun(event.outcome);
			return;
		}
		if (event.type === "queue_update") {
			const heldText = (behavior: HeldInput["behavior"]): string[] =>
				this._heldInputs
					.filter((input) => input.behavior === behavior)
					.map((input) => contentText(input.content, ""));
			this._steeringMessages = [...event.steering, ...heldText("steer")];
			this._followUpMessages = [...event.followUp, ...heldText("followUp")];
			event = { ...event, steering: this._steeringMessages, followUp: this._followUpMessages };
		}
		// Remove a placed input from the visible queue before its message_start, so listeners see the updated queue.
		if (event.type === "message_start" && event.message.role === "user") {
			this._overflowRecoveryAttempted = false;
			this._dequeuePlacedInput(event.message);
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			const stop = (event.message as AssistantMessage).stopReason;
			if (stop !== "error" && stop !== "length") this._overflowRecoveryAttempted = false;
		}
		if (event.type === "turn_end") this._lastToolResults = event.toolResults;
		if (event.type === "turn_end" && event.message.role === "assistant") {
			const stopReason = (event.message as AssistantMessage).stopReason;
			if (stopReason === "error" || stopReason === "aborted") {
				await this._dispatchFailedTurnEnd(event.message as AssistantMessage, stopReason);
			}
		}
		if (event.type === "message_start" && event.message.role === "assistant") {
			if (this._assistantStartedByHook) return;
			this._assistantStreaming = true;
		}
		if ((event.type === "message_start" || event.type === "message_end") && event.message.role === "custom") {
			const index = this._hostAnnouncedCustom.indexOf(customMessageKey(event.message));
			if (index !== -1) {
				if (event.type === "message_end") this._hostAnnouncedCustom.splice(index, 1);
				return;
			}
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			this._assistantStartedByHook = false;
			this._assistantStreaming = false;
		}
		if (event.type === "auto_retry_start") {
			// A retry durable scheduled after the run was asked to stop is not started.
			if (this._agentRunAbortRequested || this._retryCancelled) return;
			this._retryAttempt = event.attempt;
			this._retryAbortController ??= new AbortController();
		}
		if (event.type === "auto_retry_end") {
			const cancelled = this._retryCancelled || this._agentRunAbortRequested;
			const attempt = this._retryAttempt;
			this._retryAttempt = 0;
			this._retryAbortController = undefined;
			this._retryCancelled = false;
			if (cancelled) event = { type: "auto_retry_end", success: false, attempt, finalError: "Retry cancelled" };
		}
		await this._syncFinalizedContext();
		const committed = this.sessionManager.getCommittedEntriesSince(this._knownSessionEntryPosition);
		this._knownSessionEntryPosition = committed.position;
		for (const entry of committed.entries) {
			if (this._announcedSessionEntryIds.delete(entry.id)) continue;
			if (
				entry.type === "custom" ||
				entry.type === "custom_message" ||
				entry.type === "context_edit" ||
				entry.type === "compaction" ||
				entry.type === "branch_summary" ||
				entry.type === "usage"
			)
				this._emit({ type: "entry_appended", entry });
		}
		if (event.type === "agent_start") {
			if (this._earlyAgentStart) this._earlyAgentStart = false;
			else await this._extensionRunner.emit({ type: "agent_start" });
		} else if (event.type === "agent_end")
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		else if (event.type === "compaction_end") {
			const entry = getLatestCompactionEntry(this.sessionManager.getBranch());
			if (event.result !== undefined && entry !== null) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: entry,
					fromExtension: entry.fromHook ?? false,
					reason: event.reason,
					willRetry: event.willRetry,
				});
			} else {
				await this._extensionRunner.emit({
					type: "session_compact_failed",
					reason: event.reason,
					aborted: event.aborted,
					willRetry: event.willRetry,
					...(event.errorMessage === undefined ? {} : { errorMessage: event.errorMessage }),
					fromExtension: false,
				});
			}
		} else if (event.type === "turn_start") {
			if (this._earlyTurnStarts > 0) this._earlyTurnStarts--;
			else await this._emitExtensionTurnStart();
		} else if (event.type === "message_start")
			await this._extensionRunner.emit({ type: "message_start", message: event.message });
		else if (event.type === "message_update")
			await this._extensionRunner.emit({
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			});
		else if (event.type === "message_end" && event.message.role !== "assistant")
			await this._extensionRunner.emitMessageEnd({ type: "message_end", message: event.message });
		else if (event.type === "tool_execution_start")
			await this._extensionRunner.emit({
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			});
		else if (event.type === "tool_execution_update")
			await this._extensionRunner.emit({
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			});
		else if (event.type === "tool_execution_end")
			await this._extensionRunner.emit({
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
			});
		this._emit(event);
		await this._notifyAgentListeners(event);
	}

	/** Deliver a loop event to `agent.subscribe()` listeners, awaiting each. */
	private async _notifyAgentListeners(event: AgentSessionEvent): Promise<void> {
		if (this._agentListeners.size === 0 || !AGENT_EVENT_TYPES.has(event.type)) return;
		const agentEvent = event as AgentEvent;
		const signal = this._durableSignal ?? new AbortController().signal;
		for (const listener of this._agentListeners) {
			try {
				await listener(agentEvent, signal);
			} catch (error) {
				this._extensionRunner.emitError({
					extensionPath: "<runtime>",
					event: event.type,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	/**
	 * The durable run ended. As pi's loop does after `agent_end`: work queued by `agent_end` handlers first gets a fresh
	 * run; otherwise `agent_before_settle` decides, its entries and the custom messages held since the run ended are
	 * written, and a valid continuation (or queued work) starts a new run. Only then does the run settle.
	 *
	 * Unlike `turn_end` (a durable hook), this decision is not durable: a crash after the run ended and before the
	 * continuation was submitted settles the run without it.
	 */
	private async _settleRun(durableOutcome: AgentActivityOutcome): Promise<void> {
		// Inputs admitted alongside this run may still be inside input/input_queued hooks. Give them its continuation,
		// rather than settling their target first and leaving accepted input stranded until another explicit prompt.
		const preparingInput = [...this._promptPreflights].filter((preflight) => !preflight.startsRun);
		await Promise.all(preparingInput.map((preflight) => preflight.done));
		const engine = this._engine;
		// Pi's post-run automatic compaction: an overflow or truncated answer compacts and retries; a threshold compaction
		// continues when work is queued.
		if (engine !== undefined && !this._agentRunAbortRequested) {
			await this._syncFinalizedContext();
			const last = this._findLastAssistantMessage();
			const toolResults = this._lastToolResults;
			this._lastToolResults = [];
			try {
				if (last !== undefined && (await this._checkCompaction(last, true, toolResults))) {
					if (!this._agentRunAbortRequested) {
						if (this._hasHeldWork()) {
							if (await this._startHeldWork(engine)) return;
						} else if (this._boundaryContext([], "agent_before_settle").canContinue) {
							this._runEnded = false;
							await engine.continueRun();
							return;
						}
					}
				}
			} catch (error) {
				this._reportSettlementError(error);
			}
		}
		if (engine !== undefined && !this._agentRunAbortRequested && this._hasHeldWork()) {
			try {
				await this._writeEntries(engine, this._takePendingCustomDrafts(), -1);
				if (await this._startHeldWork(engine)) return;
			} catch (error) {
				this._reportSettlementError(error);
			}
		}
		let result: { entries: SessionBoundaryDraft[]; continue: boolean; valid: boolean } = {
			entries: [],
			continue: false,
			valid: true,
		};
		if (this._extensionRunner.hasHandlers("agent_before_settle")) {
			result = await this._extensionRunner.emitBoundary(
				{ type: "agent_before_settle", outcome: this._agentRunAbortRequested ? "aborted" : durableOutcome },
				(entries) => this._boundaryContext(entries, "agent_before_settle"),
			);
		}
		// The hook's entries are committed first, then the custom messages held meanwhile.
		const drafts = [...(result.valid ? result.entries : []), ...this._takePendingCustomDrafts()];
		const shouldContinue = result.continue || this._hasHeldWork();
		const continuing =
			!this._agentRunAbortRequested &&
			shouldContinue &&
			this._boundaryContext(drafts, "agent_before_settle").canContinue;
		if (result.continue && !continuing && !this._agentRunAbortRequested) {
			this._reportInvalidBoundaryContinuation("agent_before_settle");
		}
		if (engine !== undefined) {
			try {
				const entries = this._durableBoundaryEntries(drafts);
				const trigger = continuing ? entries.findLastIndex((entry) => (entry.model?.length ?? 0) > 0) : -1;
				if (continuing && (trigger !== -1 || this._hasHeldWork())) {
					// The settlement stays pending through the continuation run, which settles it.
					await this._writeEntries(engine, drafts, trigger);
					this._runEnded = false;
					await this._startHeldWork(engine);
					return;
				}
				// The entries and the end of the settlement commit together, so a crash cannot repeat or lose them.
				await engine.finishSettlement(entries);
			} catch (error) {
				this._reportSettlementError(error);
			}
		}
		// An abort requested during the hook makes the run settle aborted.
		await this._handleAgentSettled(this._agentRunAbortRequested ? "aborted" : durableOutcome);
	}

	/** Whether user input or custom work was queued for after the run. */
	private _hasHeldWork(): boolean {
		return this._heldInputs.some((input) => input.ready) || this.agent.hasQueuedMessages();
	}

	/** The custom messages held since the run ended, as boundary drafts, removed from the held list. */
	private _takePendingCustomDrafts(): SessionBoundaryDraft[] {
		return this._pendingCustomMessages.splice(0).map(
			(message): SessionBoundaryDraft => ({
				type: "custom_message",
				customType: message.customType,
				content: message.content,
				display: message.display,
				details: message.details,
			}),
		);
	}

	/** Write boundary drafts in order; the entry at `trigger` is a triggered write that starts a run when idle. */
	private async _writeEntries(
		engine: DurableEngine,
		drafts: readonly SessionBoundaryDraft[],
		trigger: number,
	): Promise<void> {
		for (const [index, entry] of this._durableBoundaryEntries(drafts).entries()) {
			await engine.writeEntry(entry, index === trigger ? { trigger: true } : {});
		}
	}

	/**
	 * Submit held user input and custom work. On an idle conversation the first one starts a run; the rest queue behind
	 * it. Returns whether anything was submitted.
	 */
	private async _startHeldWork(engine: DurableEngine): Promise<boolean> {
		const hasInputs = this._heldInputs.some((input) => input.ready);
		const custom = this.agent.peekQueuedMessages();
		this.agent.clearAllQueues();
		if (!hasInputs && custom.length === 0) return false;
		this._runEnded = false;
		await this._submitHeldInputs(engine, this._promptRunReservation);
		for (const message of custom) await engine.appendMessage(message, { trigger: true, deliverAs: "steer" });
		return true;
	}

	private _reportSettlementError(error: unknown): void {
		this._extensionRunner.emitError({
			extensionPath: "<runtime>",
			event: "agent_before_settle",
			error: error instanceof Error ? error.message : String(error),
			stack: error instanceof Error ? error.stack : undefined,
		});
	}

	/**
	 * A run settled: emit to extensions and then listeners, and start the submissions deferred meanwhile.
	 */
	private async _handleAgentSettled(outcome: AgentActivityOutcome): Promise<void> {
		const event = { type: "agent_settled", outcome } satisfies Extract<AgentSessionEvent, { type: "agent_settled" }>;
		if (this._promptRunReservation) this._promptRunReservation.state = "released";
		this._promptRunReservation = undefined;
		// An event stream can settle before the submitter's admission await returns. Do not leave its marker locked.
		for (const message of this._takeStartingRunMessages()) this.agent.steer(message);
		this._startingRunMessages = undefined;
		this._isAgentRunActive = false;
		this._runEnded = false;
		this._agentRunAbortRequested = false;
		this._durableSignal = undefined;
		await this._syncFinalizedContext();
		this._flushPendingBashMessages();
		this._cacheWarmer?.onAgentSettled();
		this._isEmittingAgentSettled = true;
		try {
			await this._extensionRunner.emit(event);
			this._emit(event);
		} finally {
			this._isEmittingAgentSettled = false;
		}
		// As pi's prompt did, callers waiting for this run resume after the submissions it deferred ran.
		const waiters = this._settledWaiters.splice(0);
		const drain = this._drainDeferredSettledActions();
		const resolve = (): void => {
			this._settling = false;
			for (const waiter of waiters) waiter();
		};
		if (drain === undefined) resolve();
		else void drain.finally(resolve);
	}

	/** Resolve once no run is active; a run that is settling resolves after its `agent_settled` emission. */
	private _whenRunSettled(): Promise<void> {
		if (!this._isAgentRunActive && !this._settling) return Promise.resolve();
		return new Promise((resolve) => this._settledWaiters.push(resolve));
	}

	/** Remove the queued text a placed user input came from, steering first. */
	private _dequeuePlacedInput(message: AgentMessage): void {
		if (message.role !== "user") return;
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		if (text.length === 0) return;
		const steering = this._steeringMessages.indexOf(text);
		if (steering !== -1) {
			this._steeringMessages.splice(steering, 1);
			this._emitQueueUpdate();
			return;
		}
		const followUp = this._followUpMessages.indexOf(text);
		if (followUp === -1) return;
		this._followUpMessages.splice(followUp, 1);
		this._emitQueueUpdate();
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model, { signal });
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	private async _getSummarizationRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		if (this.agent.streamFunction === streamSimple) {
			return this._getRequiredRequestAuth(model, signal);
		}
		// A custom stream function (SDK `streamFn`) brings its own auth: missing registry auth is not an error.
		try {
			const result = await this._modelRuntime.getAuth(model, { signal });
			if (!result) return { model };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		} catch (error) {
			if (signal?.aborted) throw error;
			return { model };
		}
	}

	/**
	 * Model and auth for built-in compaction summaries (manual, threshold, overflow, and resumed manual compaction):
	 * the `compaction.model` setting when set, otherwise `model`, the main model. Token budgets stay with the main
	 * model's compaction settings. A configured model follows the main model's auth rules, so an SDK custom stream
	 * function may supply its auth; it must still be a registered model.
	 */
	private async _getCompactionSummarizer(model: Model<any>, signal?: AbortSignal): Promise<CompactionSummarizer> {
		const configured = await resolveCompactionModel(
			this.settingsManager.getCompactionModel(),
			this._modelRuntime,
			(summarizer) => this._getSummarizationRequestAuth(summarizer, signal),
			signal,
		);
		return configured ?? (await this._getSummarizationRequestAuth(model, signal));
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */

	// =========================================================================
	// Event Subscription
	// =========================================================================

	/** Synchronize by committed rows, retaining model-context identity across progress-only events. */
	private async _syncFinalizedContext(): Promise<void> {
		const sessionId = this.sessionManager.getSessionId();
		if (sessionId !== this._knownSessionId) {
			this._knownSessionId = sessionId;
			this._bindSessionEntryCursor();
			this._finalizedContextVersion = -1;
		}
		await this.sessionManager.refreshChanges();
		if (this._finalizedContextVersion !== this.sessionManager.getContextVersion()) this._refreshFinalizedContext();
	}

	/** Start the committed-entry cursor after the committed prefix; entries still unwritten count as announced. */
	private _bindSessionEntryCursor(): void {
		this._announcedSessionEntryIds.clear();
		for (const entry of this.sessionManager.getUncommittedEntries()) this._announcedSessionEntryIds.add(entry.id);
		this._knownSessionEntryPosition = this.sessionManager.getCommittedEntryCount();
	}

	/** A host append announced by other events (or none); its committed record is not announced again. */
	private _suppressEntryAnnouncement(entryId: string): void {
		this._announcedSessionEntryIds.add(entryId);
	}

	/** Announce a host append at once, before its record is committed; the cursor does not announce it again. */
	private _announceEntry(entry: SessionEntry): void {
		this._suppressEntryAnnouncement(entry.id);
		this._emit({ type: "entry_appended", entry });
	}

	private _refreshFinalizedContext(): void {
		const projection = this.sessionManager.buildSessionProjection();
		// The projection starts with the latest compaction, even when some earlier messages are retained.
		const first = projection.entries[0]?.sourceEntry;
		const compactionId = first?.type === "compaction" ? first.id : undefined;
		if (compactionId !== this._readStateCompactionId) {
			this._readState.clear();
			this._readStateCompactionId = compactionId;
		}
		for (const entry of projection.entries) {
			for (const message of entry.messages) this._entryIdsByMessage.set(message, entry.sourceEntry.id);
		}
		this._cachedMessages = projection.messages;
		this.agent.state.messages = this._cachedMessages;
		this._finalizedContextVersion = this.sessionManager.getContextVersion();
	}

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		for (const l of this._eventListeners) {
			l(event);
		}
	}

	private _emitQueueUpdate(): void {
		this._emit({
			type: "queue_update",
			steering: [...this._steeringMessages],
			followUp: [...this._followUpMessages],
		});
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/** Disconnect from agent events during disposal. */

	/**
	 * Remove all listeners and disconnect from agent.
	 * Call this when completely done with the session.
	 */
	dispose(): Promise<void> {
		if (this._disposePromise !== undefined) return this._disposePromise;
		this._disposed = true;
		// Everything up to closing the engine is synchronous, as before the durable engine: a caller that does not await
		// sees a stale extension context and no listeners immediately.
		try {
			this._promptRunReservation?.controller.abort();
			this.abortRetry();
			this.abortCompaction();
			this.abortBranchSummary();
			this.abortBash();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}
		const runner = this._extensionRunner;
		runner.invalidate(
			"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		);
		this._eventListeners = [];
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = undefined;
			this._cacheWarmer.cancel();
		}
		this._disposePromise = this._closeDurable(runner);
		return this._disposePromise;
	}

	/** Abort the run, close the engine (releasing the database and its lock), and flush the session. */
	private async _closeDurable(runner: ExtensionRunner): Promise<void> {
		const errors: unknown[] = [];
		const engine = this._enginePromise === undefined ? undefined : await this._enginePromise.catch(() => undefined);
		if (engine !== undefined) {
			try {
				await engine.abort();
			} catch (error) {
				errors.push(error);
			}
			try {
				await engine.close();
			} catch (error) {
				errors.push(error);
			}
		}
		try {
			cleanupSessionResources(this.sessionId);
		} catch (error) {
			errors.push(error);
		}
		try {
			await this.sessionManager.flush();
		} catch (error) {
			errors.push(error);
		}
		// The engine is closed: no loop event reaches `agent.subscribe()` listeners any more.
		this._agentListeners.clear();
		for (const error of errors) {
			runner.emitError({
				extensionPath: "<durable>",
				event: "dispose",
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Refresh the public finalized transcript from the canonical session projection. */
	refreshContext(): void {
		this._refreshFinalizedContext();
	}

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current cache-warming state and the policy inputs that produced it. */
	get cacheWarmingStatus(): CacheWarmingStatus | undefined {
		return this._cacheWarmer?.status;
	}

	/** Persist the cache-warming mode and immediately reconcile active warming. */
	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.settingsManager.setCacheWarmingMode(mode);
		this._cacheWarmer?.onModeChanged();
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	/** Whether no run, input preflight, compaction, tree navigation, or runtime reload owns the context. */
	get isIdle(): boolean {
		return (
			!this._isAgentRunActive &&
			this._promptPreflights.size === 0 &&
			!this.isCompacting &&
			this._reloadReservation === undefined
		);
	}

	/** Current effective system prompt, including changes not yet sent to the model. */
	get systemPrompt(): string {
		return buildSystemPrompt(this._runSystemPromptOptions ?? this._baseSystemPromptOptions);
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools.
	 * Returns the names of tools currently set on the agent.
	 */
	getActiveToolNames(): string[] {
		return this.agent.state.tools.map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter schema, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			promptGuidelines: definition.promptGuidelines,
			exposure: this._getToolExposure(definition.name),
			...(definition.namespace ? { namespace: definition.namespace } : {}),
			...(definition.annotations ? { annotations: { ...definition.annotations } } : {}),
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	private _getToolExposure(name: string): ToolExposure {
		return this._toolDefinitions.get(name)?.definition.exposure ?? "direct";
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown tool names are ignored.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		const previous = this.getActiveToolNames();
		this._setActiveTools(toolNames);
		const active = new Set(this.getActiveToolNames());
		if (previous.some((name) => !active.has(name) && this._restoredToolNames.has(name))) {
			this._pendingToolNames.clear();
		}
	}

	private _setActiveTools(toolNames: string[]): void {
		const requested = new Set(toolNames);
		const kept = this.getActiveToolNames().filter((name) => requested.has(name));
		const validToolNames = [...new Set([...kept, ...requested])].filter(
			(name) => this._toolRegistry.has(name) && this._getToolExposure(name) !== "hidden",
		);
		this.agent.state.tools = validToolNames.flatMap((name) => {
			const tool = this._toolRegistry.get(name);
			return tool ? [tool] : [];
		});
		for (const name of validToolNames) this._pendingToolNames.delete(name);
		this._rebuildSystemPrompt(validToolNames);
		this._syncDurableLoadout();
		this._extensionRunner.notifyToolsChanged();
	}

	private async _emitExtensionTurnStart(): Promise<void> {
		await this._extensionRunner.emit({ type: "turn_start", turnIndex: this._turnIndex++, timestamp: Date.now() });
	}

	/** Run extension `agent_start` and `turn_start` handlers for a run the host is about to start. */
	private async _emitRunStartEarly(): Promise<void> {
		this._earlyAgentStart = true;
		await this._extensionRunner.emit({ type: "agent_start" });
		this._earlyTurnStarts++;
		await this._emitExtensionTurnStart();
	}

	/** Pi's structured prompt sections for `options`, in order; a forced prompt is one opaque section. */
	/** The structured prompt sections the transcript records; a forced prompt only shapes requests. */
	private _promptSections(options: NormalizedBuildSystemPromptOptions): PromptSection[] {
		return Object.entries(buildSystemPromptSections(options)).map(([key, value]) => ({ key, value }));
	}

	/** The active tools, in order. */
	private _activeAgentTools(): AgentTool[] {
		return [...this.agent.state.tools];
	}

	/**
	 * Hand the active tools to the engine. During a run the prompt follows them before the next request, keeping the
	 * run's `before_agent_start` changes, as pi refreshed it before each turn.
	 */
	private _syncDurableLoadout(): void {
		const engine = this._engine;
		if (engine === undefined) return;
		engine.setTools(this._activeAgentTools());
		const runOptions = this._runSystemPromptOptions;
		if (!this._isAgentRunActive || runOptions === undefined) return;
		const options = normalizeBuildSystemPromptOptions({
			...runOptions,
			selectedTools: this.getActiveToolNames(),
			toolSnippets: { ...this._baseSystemPromptOptions.toolSnippets, ...runOptions.toolSnippets },
			toolGuidelines: { ...this._baseSystemPromptOptions.toolGuidelines, ...runOptions.toolGuidelines },
		});
		// Keep session.systemPrompt and ctx.getSystemPrompt() in step with what the provider sees.
		this._runSystemPromptOptions = options;
		this._trackDelivery(engine.setPrompt(this._promptSections(options)), "set_active_tools");
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this._cachedMessages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.settingsManager.getSteeringMode();
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.settingsManager.getFollowUpMode();
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	private _rebuildSystemPrompt(toolNames: string[]): void {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		for (const name of this._toolRegistry.keys()) {
			const snippet = this._toolPromptSnippets.get(name);
			if (snippet) toolSnippets[name] = snippet;
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt = loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : "";
		const loadedSkills = this._resourceLoader.getSkills().skills;
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		this._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({
			cwd: this._cwd,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			toolSnippets,
			toolGuidelines: Object.fromEntries(this._toolPromptGuidelines),
		});
	}

	/**
	 * Send a forced prompt as the provider's leading system prompt without recording it.
	 *
	 * A `before_agent_start` handler that returns `systemPrompt` needs that exact text at the
	 * head of the request; a mid-conversation system message would leave the original prompt
	 * in place. The forced text is a rendering of the current prompt, so the transcript keeps
	 * its structured sections and the request is projected instead: the system messages
	 * collapse into one head holding the forced text and the current tools. Runs after the
	 * `context` extension handlers.
	 */
	/**
	 * Insert the `<project_instructions>` message (AGENTS.md files) right after the leading system message of one
	 * request. It is request-only, never persisted, and identical across the session's requests, so it extends the
	 * cached prefix. A forced prompt replaces the whole prompt, project instructions included.
	 */
	private _withProjectInstructions(messages: AgentMessage[]): AgentMessage[] {
		const options = this._runSystemPromptOptions ?? this._baseSystemPromptOptions;
		if (options.forceSystemPrompt !== undefined) return messages;
		const text = this._renderProjectInstructions(options.contextFiles);
		if (text === undefined) return messages;
		const index = messages[0]?.role === "system" ? 1 : 0;
		const instructions: AgentMessage = {
			role: "user",
			content: [{ type: "text", text }],
			timestamp: messages[0]?.timestamp ?? 0,
		};
		return [...messages.slice(0, index), instructions, ...messages.slice(index)];
	}

	/**
	 * The project instructions message text, rendered again only when the files changed: every request of a run sends
	 * the same files. Compared by path and content, since prompt options are shared with extensions and mutable.
	 */
	private _renderProjectInstructions(
		contextFiles: ReadonlyArray<{ path: string; content: string }>,
	): string | undefined {
		const cached = this._projectInstructions;
		if (
			cached !== undefined &&
			cached.files.length === contextFiles.length &&
			cached.files.every(
				(file, index) => file.path === contextFiles[index]!.path && file.content === contextFiles[index]!.content,
			)
		)
			return cached.text;
		const text = renderProjectInstructions(contextFiles);
		this._projectInstructions = { files: contextFiles.map(({ path, content }) => ({ path, content })), text };
		return text;
	}

	private _projectForcedPrompt(messages: AgentMessage[]): AgentMessage[] {
		const forced = this._runSystemPromptOptions?.forceSystemPrompt;
		if (forced === undefined) return messages;
		const current = getCurrentSystemMessage(messages);
		const head: SystemMessage = {
			role: "system",
			content: forced,
			...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
			timestamp: current?.timestamp ?? Date.now(),
		};
		return [head, ...messages.filter((message) => message.role !== "system")];
	}

	/** Restore the active tool loadout declared by the session transcript, if it declares one. */
	private _restoreToolsFromTranscript(): void {
		this._pendingToolNames.clear();
		this._restoredToolNames.clear();
		const current = getCurrentSystemMessage(this.sessionManager.buildSessionContext().messages);
		if (!current) return;
		const names = (current.toolsAdded ?? []).map((tool) => tool.name);
		this._restoredToolNames = new Set(names);
		this._setActiveTools(names);
		this._pendingToolNames = new Set(
			names.filter(
				(name) =>
					!this._toolRegistry.has(name) &&
					(!this._allowedToolNames || this._allowedToolNames.has(name)) &&
					!this._excludedToolNames?.has(name),
			),
		);
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	private async _runInputHandlers(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> {
		if (!this._extensionRunner.hasHandlers("input")) {
			return { text, images };
		}

		const inputResult = await this._extensionRunner.emitInput(text, images, source, streamingBehavior);
		if (inputResult.action === "handled") {
			return undefined;
		}
		if (inputResult.action === "transform") {
			return { text: inputResult.text, images: inputResult.images ?? images };
		}
		return { text, images };
	}

	private _startCacheWarming(): void {
		const model = this.model;
		const cacheWarmer = this._cacheWarmer;
		if (model === undefined || cacheWarmer?.start === undefined) return;
		const retry = this.settingsManager.getProviderRetrySettings();
		const idleTimeout = this.settingsManager.getHttpIdleTimeoutMs();
		const options: ModelsSimpleStreamOptions = {
			sessionId: this.sessionId,
			timeoutMs: retry.timeoutMs ?? (idleTimeout === 0 ? 2147483647 : idleTimeout),
			websocketConnectTimeoutMs: this.settingsManager.getWebSocketConnectTimeoutMs(),
			maxRetries: retry.maxRetries,
			maxRetryDelayMs: retry.maxRetryDelayMs,
			...this.settingsManager.getThinkingBudgets(),
		};
		const messages = this.agent.state.messages;
		cacheWarmer.start(
			{ model, context: normalizeContext({ messages: convertToLlm(this.messages) }), options },
			() => {
				const currentModel = this.agent.state.model;
				const currentMessages = this.agent.state.messages;
				return (
					currentModel.provider === model.provider &&
					currentModel.id === model.id &&
					messages.length <= currentMessages.length &&
					messages.every((message, index) => currentMessages[index] === message)
				);
			},
		);
	}

	private async _normalizePromptImages(
		images: ImageContent[] | undefined,
	): Promise<{ images: ImageContent[]; hints: string[] }> {
		if (!images) return { images: [], hints: [] };

		const normalizedImages: ImageContent[] = [];
		const hints: string[] = [];
		for (const image of images) {
			const processed = await processImage(Uint8Array.from(Buffer.from(image.data, "base64")), image.mimeType, {
				autoResizeImages: this.settingsManager.getImageAutoResize(),
				resizeOptions: this.model?.inputLimits?.images?.resize,
			});
			if (!processed.ok) {
				hints.push(processed.message);
				continue;
			}
			normalizedImages.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
			hints.push(...processed.hints);
		}
		return { images: normalizedImages, hints };
	}

	/** Reject admissions before they can observe a context being replaced. Extension commands run outside preflight. */
	private _assertInputAdmissionAllowed(): void {
		if (this._disposed) throw new Error("AgentSession is disposed");
		if (this._reloadReservation !== undefined)
			throw new Error("Wait for the current reload to finish before submitting input.");
		if (this._compactionAbortController !== undefined || this._branchSummaryAbortController !== undefined) {
			throw new Error(
				"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
			);
		}
	}

	/** Reserve before any await, so neither maintenance nor another input can start a competing idle run. */
	private _reservePromptPreflight(): PromptPreflight {
		this._assertInputAdmissionAllowed();
		const startsRun = !this.isStreaming && !this._promptRunReservation && this._promptPreflights.size === 0;
		if (startsRun) {
			this._promptRunReservation = { state: "preflight", controller: new AbortController() };
			this._startingRunMessages = [];
		}
		return this._trackPromptPreflight(this._promptRunReservation, startsRun);
	}

	private _trackPromptPreflight(run: PromptRunReservation | undefined, startsRun: boolean): PromptPreflight {
		let release!: () => void;
		const done = new Promise<void>((resolve) => {
			release = resolve;
		});
		const preflight = { run, startsRun, done, release };
		this._promptPreflights.add(preflight);
		return preflight;
	}

	private _releasePromptPreflight(preflight: PromptPreflight): void {
		if (this._promptPreflights.delete(preflight)) preflight.release();
	}

	/** Handled, failed, or cancelled prompts leave accepted queued input visible for the next explicit prompt. */
	private async _finishPromptPreflight(preflight: PromptPreflight): Promise<void> {
		try {
			if (preflight.startsRun && preflight.run?.state === "preflight") await this._failRunStart(preflight.run);
		} finally {
			this._releasePromptPreflight(preflight);
		}
	}

	/**
	 * Prepare a run started by a user message or an idle custom message: compact first when needed, then mark the
	 * session busy (see {@link _beginRunStart}), emit before_agent_start, and apply the run's prompt options and tool
	 * loadout. Returns the messages that follow the starting message, in pi's order: pending "nextTurn" messages,
	 * before_agent_start messages, then custom work a cancelled run left queued. The caller submits the run, or calls
	 * {@link _failRunStart} when it cannot.
	 */
	private async _prepareRun(trigger: BeforeAgentStartTrigger, preflight: PromptPreflight): Promise<AgentMessage[]> {
		// The reservation also spans automatic pre-prompt compaction, without continuing the previous run.
		preflight.run?.controller.signal.throwIfAborted();
		const lastAssistant = this._findLastAssistantMessage();
		if (lastAssistant) await this._checkCompaction(lastAssistant, false);
		preflight.run?.controller.signal.throwIfAborted();
		this._beginRunStart(preflight);
		const selectedToolsBefore = [...this._baseSystemPromptOptions.selectedTools];
		const before = await this._extensionRunner.emitBeforeAgentStart(trigger, this._baseSystemPromptOptions);
		const messages: AgentMessage[] = [...this._pendingNextTurnMessages];
		this._pendingNextTurnMessages = [];
		for (const message of before.messages) {
			messages.push({
				role: "custom",
				customType: message.customType,
				// Untyped extensions can pass null/missing content; normalize at ingestion.
				content: message.content ?? [],
				display: message.display,
				details: message.details,
				timestamp: Date.now(),
			});
		}
		messages.push(...this.agent.peekQueuedMessages());
		this.agent.clearAllQueues();
		// Handlers may edit selectedTools or call setActiveTools(), which updates the live loadout instead. An explicit
		// edit wins; otherwise the live loadout is authoritative, so a setActiveTools() call is not undone here.
		const handlerEditedTools =
			before.systemPromptOptions.selectedTools.length !== selectedToolsBefore.length ||
			before.systemPromptOptions.selectedTools.some((name, index) => name !== selectedToolsBefore[index]);
		if (handlerEditedTools) this.setActiveToolsByName(before.systemPromptOptions.selectedTools);
		before.systemPromptOptions.selectedTools = this.getActiveToolNames();
		this._runSystemPromptOptions = before.systemPromptOptions;
		this._pendingToolNames.clear();
		return messages;
	}

	/**
	 * Mark the session busy while a run is being prepared (upstream earendil-works/pi#10739): custom messages sent with
	 * `triggerTurn` and queued user input join the starting run instead of starting another, and an abort requested
	 * meanwhile aborts the run once it starts.
	 */
	private _beginRunStart(preflight: PromptPreflight): void {
		this._isAgentRunActive = true;
		this._agentRunAbortRequested = false;
		if (preflight.run) preflight.run.state = "starting";
		// Synchronous handoff: maintenance can never observe neither reservation nor active run.
		this._releasePromptPreflight(preflight);
	}

	/** Take a batch without releasing preparation: durable's prompt storage and admission still await commits. */
	private _takeStartingRunMessages(): CustomMessage[] {
		return this._startingRunMessages?.splice(0) ?? [];
	}

	/** A run could not start: retain user queues, and place held custom messages without triggering another run. */
	private async _failRunStart(reservation: PromptRunReservation | undefined): Promise<void> {
		if (reservation !== this._promptRunReservation) return;
		// Run preparation may already have released preflight. Protect its cleanup writes and their synchronous listeners.
		const cleanup = this._trackPromptPreflight(reservation, false);
		if (reservation) reservation.state = "released";
		this._promptRunReservation = undefined;
		const held = this._takeStartingRunMessages();
		this._startingRunMessages = undefined;
		this._isAgentRunActive = false;
		for (const resolve of this._settledWaiters.splice(0)) resolve();
		try {
			for (const message of held) await this.sendCustomMessage(message);
		} finally {
			this._releasePromptPreflight(cleanup);
		}
	}

	/** Join held inputs only after primary admission; an abort during preparation never starts held work. */
	private async _afterRunSubmitted(
		engine: DurableEngine,
		reservation: PromptRunReservation | undefined,
	): Promise<void> {
		if (reservation?.state === "released") return;
		if (reservation) reservation.state = "running";
		const custom = this._takeStartingRunMessages();
		this._startingRunMessages = undefined;
		if (this._agentRunAbortRequested) {
			for (const message of custom) this.agent.steer(message);
			await engine.abort();
			return;
		}
		for (const message of custom) await engine.appendMessage(message, { trigger: true, deliverAs: "steer" });
		await this._submitHeldInputs(engine, reservation);
	}

	/**
	 * Start a run from an idle custom message sent with `triggerTurn`. It is prepared like a prompt, so
	 * before_agent_start handlers set the run's prompt sections and messages (upstream earendil-works/pi#10739).
	 */
	private async _startCustomRun(message: CustomMessage): Promise<void> {
		const preflight = this._reservePromptPreflight();
		try {
			if (!preflight.startsRun) throw new Error("Agent is already processing.");
			await this._submitCustomRun(message, preflight);
		} finally {
			await this._finishPromptPreflight(preflight);
		}
	}

	private async _submitCustomRun(message: CustomMessage, preflight: PromptPreflight): Promise<void> {
		this._flushPendingBashMessages();
		let after: AgentMessage[];
		try {
			after = await this._prepareRun({ messageType: "custom", message }, preflight);
		} catch (error) {
			if (this._startingRunMessages !== undefined) await this._failRunStart(preflight.run);
			throw error;
		}
		// Wait for this run's settlement, registered before submitting so it includes the submissions it defers.
		const settled = this._whenRunSettled();
		let engine: DurableEngine;
		let submission: Submission;
		try {
			engine = await this._engineOrThrow();
			await engine.markSettlementPending();
			// Handlers may change the loadout; the run's first request offers it.
			await this._emitRunStartEarly();
			await this._alignEngineBranch(engine);
			engine.setTools(this._activeAgentTools());
			await engine.setPrompt(this._promptSections(this._runSystemPromptOptions ?? this._baseSystemPromptOptions));
			after.push(...this._takeStartingRunMessages());
			submission = await engine.appendMessage(message, { trigger: true, after });
		} catch (error) {
			await this._failRunStart(preflight.run);
			throw error;
		}
		await this._afterRunSubmitted(engine, preflight.run);
		await submission.wait(BACKGROUND_CONTEXT);
		await settled;
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		const preflightResult = options?.preflightResult;
		const runner = this._extensionRunner;
		const mayBeCommand = (options?.expandPromptTemplates ?? true) && text.startsWith("/");
		const commandEnd = mayBeCommand ? text.indexOf(" ") : -1;
		const command = mayBeCommand
			? runner.getCommand(text.slice(1, commandEnd === -1 ? undefined : commandEnd))
			: undefined;
		const args = command && commandEnd !== -1 ? text.slice(commandEnd + 1) : "";
		if (command?.runAfterSettlement && this._postSettlementCommandPending) {
			throw new Error("A command is already scheduled after settlement.");
		}
		if (this._isEmittingAgentSettled) {
			if (command?.runAfterSettlement) {
				this._postSettlementCommandPending = true;
				this._deferUntilAgentSettled(async () => {
					// Only hand off here: teardown waits for this drain, so the drain cannot await the command.
					void this._runCommandAfterSettlement(runner, command, args);
				}, "user");
				preflightResult?.("queued");
			} else {
				this._deferUntilAgentSettled(() => this.prompt(text, options), "user");
			}
			return;
		}
		if (this._reloadReservation !== undefined)
			throw new Error("Wait for the current reload to finish before submitting input.");
		// Detect commands synchronously: unknown slash inputs must reserve before their first await too.
		if (command) {
			await this._executeExtensionCommand(runner, command, args);
			preflightResult?.("handled");
			return;
		}
		if (this._deferUntilAgentSettled(() => this.prompt(text, options), "user")) return;
		const preflight = this._reservePromptPreflight();
		try {
			const processed = await this._runInputHandlers(
				text,
				options?.images,
				options?.source ?? "interactive",
				this.isStreaming || !preflight.startsRun ? options?.streamingBehavior : undefined,
			);
			if (preflight.startsRun) preflight.run?.controller.signal.throwIfAborted();
			if (processed === undefined) {
				preflightResult?.("handled");
				return;
			}
			await this._submitPromptWithInput(processed.text, processed.images, options, preflight);
		} finally {
			await this._finishPromptPreflight(preflight);
		}
	}

	/** Align admission after startup hooks have persisted their entries, without moving the selected tree leaf. */
	private async _alignEngineBranch(engine: DurableEngine): Promise<void> {
		await this.sessionManager.refresh();
		const leaf = this.sessionManager.getLeafId();
		if (leaf === null && this.sessionManager.getEntryCount() === 0) return;
		const position = leaf === null ? undefined : this.sessionManager.durablePositionOf(leaf);
		if (leaf !== null && !position) throw new Error(`Selected session entry ${leaf} has no durable position`);
		if (position?.atTip && position.conversationId === engine.conversationId) return;
		await engine.selectBranch(position, { moveSettlement: true });
		if (this.model) await engine.setModel(this.model, this.thinkingLevel);
	}

	/** Re-admit already transformed input after cancellation/settlement, without running its input hooks twice. */
	private async _promptWithInput(
		currentText: string,
		currentImages: ImageContent[] | undefined,
		options?: PromptOptions,
	): Promise<void> {
		const preflight = this._reservePromptPreflight();
		try {
			await this._submitPromptWithInput(currentText, currentImages, options, preflight);
		} finally {
			await this._finishPromptPreflight(preflight);
		}
	}

	private async _submitPromptWithInput(
		currentText: string,
		currentImages: ImageContent[] | undefined,
		options: PromptOptions | undefined,
		preflight: PromptPreflight,
	): Promise<void> {
		if (this._deferUntilAgentSettled(() => this._promptWithInput(currentText, currentImages, options), "user")) {
			return;
		}
		const preflightResult = options?.preflightResult;
		const input: ExpandedInput =
			(options?.expandPromptTemplates ?? true) ? this._expandInput(currentText) : { text: currentText, after: [] };
		if (!preflight.startsRun) {
			if (options?.streamingBehavior === undefined) {
				throw new Error(
					"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
				);
			}
			await this._queueInput(
				options.streamingBehavior,
				input,
				currentImages,
				options.source ?? "interactive",
				preflight,
			);
			preflightResult?.("queued");
			return;
		}
		this._flushPendingBashMessages();
		if (!this.model) throw new Error(formatNoModelSelectedMessage());
		await this._getRequiredRequestAuth(this.model, preflight.run?.controller.signal);
		preflight.run?.controller.signal.throwIfAborted();
		let messages: AgentMessage[];
		let content: (TextContent | ImageContent)[];
		try {
			const runMessages = await this._prepareRun(
				{ messageType: "user", prompt: input.text, images: currentImages },
				preflight,
			);
			// The mentioned skills follow the user message directly, before the run's other messages.
			messages = [...input.after, ...runMessages];
			// Normalized after before_agent_start, so a model a handler selected determines the resize profile.
			const normalized = await this._normalizePromptImages(currentImages);
			content = [
				{
					type: "text",
					text: normalized.hints.length === 0 ? input.text : `${input.text}\n\n${normalized.hints.join("\n")}`,
				},
				...normalized.images,
			];
		} catch (error) {
			if (this._startingRunMessages !== undefined) await this._failRunStart(preflight.run);
			throw error;
		}
		// Wait for this run's settlement, registered before submitting so it includes the submissions it defers.
		const settled = this._whenRunSettled();
		let engine: DurableEngine;
		let submission: Submission;
		try {
			preflightResult?.("started");
			engine = await this._engineOrThrow();
			await engine.markSettlementPending();
			// Handlers may change the loadout; the run's first request offers it.
			await this._emitRunStartEarly();
			// Align while preparation still holds queued input; ending it first would let input start its own run.
			await this._alignEngineBranch(engine);
			messages.push(...this._takeStartingRunMessages());
			submission = await engine.prompt(content, {
				systemPrompt: this._promptSections(this._runSystemPromptOptions ?? this._baseSystemPromptOptions),
				tools: this._activeAgentTools(),
				messages,
				whenBusy: "reject",
			});
		} catch (error) {
			await this._failRunStart(preflight.run);
			if (error instanceof Error && error.message.includes("is busy")) {
				throw new Error(
					"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
				);
			}
			throw error;
		}
		await this._afterRunSubmitted(engine, preflight.run);
		await submission.wait(BACKGROUND_CONTEXT);
		await settled;
		await this.sessionManager.refresh();
		this._startCacheWarming();
	}

	/**
	 * Queue already processed input with the hidden messages that follow it. Steering joins the run after its current
	 * tool round; follow-up input runs after the run's last answer. The visible queue holds the text as typed.
	 */
	private async _queueInput(
		behavior: "steer" | "followUp",
		input: ExpandedInput,
		images: ImageContent[] | undefined,
		source: InputSource,
		preflight: PromptPreflight,
	): Promise<void> {
		const queued: HeldInput = {
			behavior,
			content: [{ type: "text", text: input.text }, ...(images ?? [])],
			after: input.after,
			ready: false,
		};
		this._heldInputs.push(queued);
		(behavior === "steer" ? this._steeringMessages : this._followUpMessages).push(input.text);
		this._emitQueueUpdate();
		await this._extensionRunner.emit({ type: "input_queued", behavior, source });
		queued.ready = true;
		if (!this._heldInputs.includes(queued)) return;
		if (preflight.startsRun) {
			if (!preflight.run?.controller.signal.aborted) await this._startQueuedRun(queued, preflight);
			return;
		}
		if (this._shouldHoldQueuedInput(preflight.run)) return;
		const engine = await this._engineOrThrow();
		// Opening/resuming the engine is another await at which cancellation or settlement may release the target.
		if (!this._heldInputs.includes(queued) || this._shouldHoldQueuedInput(preflight.run)) return;
		this._heldInputs.splice(this._heldInputs.indexOf(queued), 1);
		await this._submitQueuedInput(engine, queued);
	}

	/** Preserve the idle steer/followUp API's admission-only wait, but reserve until durable has accepted its run. */
	private async _startQueuedRun(input: HeldInput, preflight: PromptPreflight): Promise<void> {
		this._beginRunStart(preflight);
		let engine: DurableEngine;
		try {
			engine = await this._engineOrThrow();
			await this._alignEngineBranch(engine);
			if (!this._heldInputs.includes(input)) {
				await this._failRunStart(preflight.run);
				return;
			}
			this._heldInputs.splice(this._heldInputs.indexOf(input), 1);
			await this._submitQueuedInput(engine, {
				...input,
				after: [...input.after, ...this._takeStartingRunMessages()],
			});
		} catch (error) {
			if (!this._heldInputs.includes(input)) this._heldInputs.unshift(input);
			await this._failRunStart(preflight.run);
			throw error;
		}
		// Once primary admission succeeded, a later delivery failure must never requeue the primary input.
		await this._afterRunSubmitted(engine, preflight.run);
	}

	private _shouldHoldQueuedInput(target: PromptRunReservation | undefined): boolean {
		return (
			this._runEnded ||
			this._startingRunMessages !== undefined ||
			target?.state === "released" ||
			(!this.isStreaming && this._promptPreflights.size > 0)
		);
	}

	/** Transfer one item at a time so durable queue updates cannot hide the host's not-yet-submitted items. */
	private async _submitHeldInputs(
		engine: DurableEngine,
		reservation: PromptRunReservation | undefined,
	): Promise<void> {
		for (const input of [...this._heldInputs]) {
			if (this._agentRunAbortRequested || reservation?.state === "released") return;
			const index = this._heldInputs.indexOf(input);
			if (index === -1 || !input.ready) continue;
			this._heldInputs.splice(index, 1);
			await this._submitQueuedInput(engine, input);
		}
	}

	private async _submitQueuedInput(engine: DurableEngine, input: HeldInput): Promise<void> {
		if (input.behavior === "steer") await engine.steer(input.content, input.after);
		else await engine.followUp(input.content, input.after);
	}

	private _assertQueueableInput(text: string): void {
		if (!text.startsWith("/")) return;
		const commandName = text.slice(1).split(/\s/u, 1)[0] ?? "";
		if (this._extensionRunner.getCommand(commandName)) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/** A session-control command can await the source session only from outside its delivery and settle queues. */
	private async _runCommandAfterSettlement(
		runner: ExtensionRunner,
		command: ResolvedCommand,
		args: string,
	): Promise<void> {
		try {
			await this.waitForIdle();
			if (this._disposed || this._extensionRunner !== runner || this._reloadReservation !== undefined) return;
			await this._executeExtensionCommand(runner, command, args);
		} catch (error) {
			this._reportExtensionCommandError(runner, command, error);
		} finally {
			this._postSettlementCommandPending = false;
		}
	}

	private async _executeExtensionCommand(
		runner: ExtensionRunner,
		command: ResolvedCommand,
		args: string,
	): Promise<void> {
		try {
			await command.handler(args, runner.createCommandContext());
		} catch (error) {
			this._reportExtensionCommandError(runner, command, error);
		}
	}

	private _reportExtensionCommandError(runner: ExtensionRunner, command: ResolvedCommand, error: unknown): void {
		runner.emitError({
			extensionPath: `command:${command.invocationName}`,
			event: "command",
			error: error instanceof Error ? error.message : String(error),
		});
	}

	/**
	 * Expand one submitted text. A leading `/skill:name` command and prompt templates rewrite the text; `@skill:name`
	 * mentions leave it as typed and add the skill's `<skill>` block as a hidden message that follows it (Claude Code
	 * attachments, Codex skill injections). Mentions are read from the submitted text only, so skill and template bodies
	 * never pull in further skills; unknown names stay plain text.
	 */
	private _expandInput(text: string): ExpandedInput {
		const expanded = expandPromptTemplate(this._expandSkillCommand(text), [...this.promptTemplates]);
		const commandSkill = text.startsWith("/skill:") ? text.slice(7).split(" ", 1)[0] : undefined;
		const skills = this.resourceLoader.getSkills().skills;
		const after: CustomMessage<SkillMentionDetails>[] = [];
		for (const name of findMentions(text, "skill")) {
			const skill = name === commandSkill ? undefined : skills.find((candidate) => candidate.name === name);
			const block = skill ? this._skillBlock(skill) : undefined;
			if (!skill || !block) continue;
			after.push({
				role: "custom",
				customType: SKILL_MENTION_MESSAGE_TYPE,
				content: block,
				display: false,
				details: { name: skill.name, location: skill.filePath },
				timestamp: Date.now(),
			});
		}
		return { text: expanded, after };
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the expanded text, or the original text if not a skill command or skill not found.
	 * Emits errors via extension runner if file read fails.
	 */
	private _expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) return text; // Unknown skill, pass through

		const skillBlock = this._skillBlock(skill);
		if (!skillBlock) return text; // Return original on error
		return args ? `${skillBlock}\n\n${args}` : skillBlock;
	}

	/** The `<skill>` block of one skill; a read failure is reported like an extension error and yields undefined. */
	private _skillBlock(skill: Skill): string | undefined {
		try {
			const body = stripFrontmatter(readFileSync(skill.filePath, "utf-8")).trim();
			return `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
		} catch (err) {
			this._extensionRunner.emitError({
				extensionPath: skill.filePath,
				event: "skill_expansion",
				error: err instanceof Error ? err.message : String(err),
			});
			return undefined;
		}
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async steer(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		return this._queueUserInput(text, images, "steer", options?.source ?? "interactive");
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 */
	async followUp(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		return this._queueUserInput(text, images, "followUp", options?.source ?? "interactive");
	}

	private async _queueUserInput(
		text: string,
		images: ImageContent[] | undefined,
		behavior: "steer" | "followUp",
		source: InputSource,
	): Promise<QueuedInputDisposition> {
		this._assertQueueableInput(text);
		const options: PromptOptions = { images, streamingBehavior: behavior, source };
		if (this._deferUntilAgentSettled(() => this.prompt(text, options), "user")) return "queued";
		const preflight = this._reservePromptPreflight();
		try {
			const processed = await this._runInputHandlers(
				text,
				images,
				source,
				this.isStreaming || !preflight.startsRun ? behavior : undefined,
			);
			if (processed === undefined) return "handled";
			if (
				this._deferUntilAgentSettled(() => this._promptWithInput(processed.text, processed.images, options), "user")
			) {
				return "queued";
			}
			await this._queueInput(behavior, this._expandInput(processed.text), processed.images, source, preflight);
			return "queued";
		} finally {
			await this._finishPromptPreflight(preflight);
		}
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles four cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Streaming + triggerTurn false: appended to state/session once the current turn ends
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		if (this._reloadReservation !== undefined || options?.triggerTurn === true) this._assertInputAdmissionAllowed();
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			content: message.content ?? [],
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		if (options?.deliverAs === "nextTurn") {
			this._pendingNextTurnMessages.push(appMessage);
			return;
		}
		// A run is being prepared: the message joins it, after its starting message, instead of starting another.
		if (this._startingRunMessages !== undefined && options?.triggerTurn !== false) {
			this._startingRunMessages.push(appMessage);
			return;
		}
		if (this.isStreaming && options?.triggerTurn !== false) {
			if (this._agentRunAbortRequested || this._runEnded) {
				// The run is being cancelled or settling: keep the work queued for a continuation or the next run.
				if (options?.deliverAs === "followUp") this.agent.followUp(appMessage);
				else this.agent.steer(appMessage);
				return;
			}
			// Delivered like steering (after the current tool round) or follow-up input (after the last answer).
			await (await this._engineOrThrow()).appendMessage(appMessage, {
				trigger: true,
				deliverAs: options?.deliverAs === "followUp" ? "followUp" : "steer",
			});
			return;
		}
		if (options?.triggerTurn) {
			if (this._deferUntilAgentSettled(() => this.sendCustomMessage(message, options), "custom")) return;
			await this._startCustomRun(appMessage);
			return;
		}
		if (this._runEnded && this.isStreaming) {
			// The run is settling: written at settlement, before any continuation.
			this._pendingCustomMessages.push(appMessage);
			return;
		}
		if (this.isStreaming) {
			// Placed at the run's next boundary, never between a tool call and its result.
			await (await this._engineOrThrow()).appendMessage(appMessage);
			return;
		}
		// Idle: appended and announced at once, as pi did, so code after the call sees it in the transcript. The session
		// writes it to durable storage in order; the stream's events for that entry are not repeated.
		const entryId = this.sessionManager.appendCustomMessageEntry(
			appMessage.customType,
			appMessage.content,
			appMessage.display,
			appMessage.details,
		);
		this._suppressEntryAnnouncement(entryId);
		this._refreshFinalizedContext();
		this._hostAnnouncedCustom.push(customMessageKey(appMessage));
		this._emit({ type: "message_start", message: appMessage });
		this._emit({ type: "message_end", message: appMessage });
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 * @param options.expandPromptTemplates Whether to dispatch extension commands and expand skill commands and prompt templates. Default: false.
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): Promise<void> {
		await this._sendUserMessage(content, options);
	}

	/** `sendUserMessage` with a callback once the input was handled, queued, or started. */
	private async _sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean } | undefined,
		admitted?: () => void,
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		try {
			await this.prompt(text, {
				expandPromptTemplates: options?.expandPromptTemplates ?? false,
				streamingBehavior: options?.deliverAs,
				images,
				source: "extension",
				...(admitted === undefined ? {} : { preflightResult: () => admitted() }),
			});
		} finally {
			admitted?.();
		}
	}

	/**
	 * Clear all queued messages and return them.
	 * Useful for restoring to editor when user aborts.
	 * @returns Object with steering and followUp arrays
	 */
	clearQueue(): { steering: string[]; followUp: string[] } {
		const steering = [...this._steeringMessages];
		const followUp = [...this._followUpMessages];
		this._steeringMessages = [];
		this._followUpMessages = [];
		this._heldInputs = [];
		if (this._engineOpened()) void this._engineOrThrow().then((engine) => engine.clearQueue());
		this._emitQueueUpdate();
		return { steering, followUp };
	}

	/** Number of pending user messages, including submissions deferred until settlement. */
	get pendingMessageCount(): number {
		return (
			this._steeringMessages.length +
			this._followUpMessages.length +
			this._deferredSettledActions.filter((deferred) => deferred.messageRole === "user").length
		);
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return this._steeringMessages;
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		return this._followUpMessages;
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
	async abort(): Promise<void> {
		await this._abort(true);
	}

	/** `abort()`; a manual compaction aborting the run first does not wait for itself when it was resumed. */
	private async _abort(waitForResumedCompaction: boolean, ownCompaction?: AbortController): Promise<void> {
		if (this._isAgentRunActive) this._agentRunAbortRequested = true;
		this._promptRunReservation?.controller.abort();
		this.abortRetry();
		if (this._compactionAbortController !== ownCompaction) this._compactionAbortController?.abort();
		this._autoCompactionAbortController?.abort();
		this.abortBranchSummary();
		if (this._engineOpened()) await (await this._engineOrThrow()).abort();
		await this._waitForIdle(waitForResumedCompaction);
	}

	/** Resolve when no run, tracked delivery, or deferred submission remains, with all events delivered. */
	async waitForIdle(): Promise<void> {
		await this._waitForIdle(true);
	}

	private async _waitForIdle(waitForResumedCompaction: boolean): Promise<void> {
		for (;;) {
			await Promise.all([...this._promptPreflights].map((preflight) => preflight.done));
			await this._settleDeliveries();
			if (this._deferredDrain !== undefined) await this._deferredDrain;
			if (this._engineOpened()) await (await this._engineOrThrow()).waitForIdle();
			if (waitForResumedCompaction && this._resumedCompaction !== undefined) await this._resumedCompaction;
			await this._whenRunSettled();
			if (
				!this._isAgentRunActive &&
				this._promptPreflights.size === 0 &&
				!this._settling &&
				(!waitForResumedCompaction || this._resumedCompaction === undefined) &&
				this._pendingDeliveries.size === 0 &&
				this._deferredDrain === undefined &&
				this._deferredSettledActions.length === 0
			) {
				return;
			}
		}
	}

	/** Whether the durable engine was opened or is opening; a new session opens it on first use. */
	private _engineOpened(): boolean {
		return this._engine !== undefined || this._enginePromise !== undefined;
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured and saves to the session transcript.
	 * Persists to global defaults only when options.persist is true.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>, options: ModelMutationOptions = {}): Promise<void> {
		if (!(await this._modelRuntime.checkAuth(model.provider)))
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		const previousModel = this.model;
		const requestedThinkingLevel = this._getThinkingLevelForModelSwitch(model);
		const thinkingLevel = getSupportedThinkingLevels(model).includes(requestedThinkingLevel)
			? requestedThinkingLevel
			: (clampThinkingLevel(model, requestedThinkingLevel) as ThinkingLevel);
		await (await this._engineOrThrow()).setModel(model, thinkingLevel);
		this._durableModels?.setFallbackModel(model);
		this.agent.state.model = model;
		this.sessionManager.appendModelChange(model.provider, model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
			this._addPersistedDefaultToNonEmptyScope(model);
		}
		// Records and announces a thinking change, as pi did; the engine already has the level.
		this.setThinkingLevel(requestedThinkingLevel);
		await this._emitModelSelect(model, previousModel, "set");
	}

	private _addPersistedDefaultToNonEmptyScope(model: Model<any>): void {
		if (this._scopedModels.length === 0) return;
		if (this._scopedModels.some((scoped) => modelsAreEqual(scoped.model, model))) return;

		this._scopedModels = [...this._scopedModels, { model }];

		const enabledModels = this.settingsManager.getEnabledModels();
		if (!enabledModels?.length) return;

		const modelReference = `${model.provider}/${model.id}`;
		if (enabledModels.some((pattern) => pattern.toLowerCase() === modelReference.toLowerCase())) return;
		this.settingsManager.setEnabledModels([...enabledModels, modelReference]);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options: ModelMutationOptions = {},
	): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction, options);
		}
		return this._cycleAvailableModel(direction, options);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableIds = new Set(
			this._modelRuntime.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`),
		);
		const scopedModels = this._scopedModels.filter((scoped) =>
			availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`),
		);
		if (scopedModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = scopedModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);

		// Apply model
		this._durableModels?.setFallbackModel(next.model);
		this.agent.state.model = next.model;
		this.sessionManager.appendModelChange(next.model.provider, next.model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);
			this._addPersistedDefaultToNonEmptyScope(next.model);
		}

		// Apply thinking level for the new model.
		// - Explicit scoped model thinking level overrides defaults
		// - Per-model thinking level overrides take priority over the global default
		// setThinkingLevel clamps to model capabilities.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(next.model, currentModel, "cycle");

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = this._modelRuntime.getAvailableSnapshot();
		if (availableModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = availableModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		this._durableModels?.setFallbackModel(nextModel);
		this.agent.state.model = nextModel;
		this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);
			this._addPersistedDefaultToNonEmptyScope(nextModel);
		}

		// Apply thinking level for the new model.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(nextModel, currentModel, "cycle");

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves the clamped level to the session transcript only if the level actually changes.
	 * Persists the requested level to global defaults only when options.persist is true.
	 */
	setThinkingLevel(level: ThinkingLevel, options: ModelMutationOptions = {}): void {
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level)
			? level
			: this.model
				? (clampThinkingLevel(this.model, level) as ThinkingLevel)
				: "off";
		const previousLevel = this.agent.state.thinkingLevel;
		if (options.persist) this.settingsManager.setDefaultThinkingLevel(level);
		if (effectiveLevel === previousLevel) return;
		this.agent.state.thinkingLevel = effectiveLevel;
		this.sessionManager.appendThinkingLevelChange(effectiveLevel);
		void this._engineOrThrow().then((engine) => engine.setThinkingLevel(effectiveLevel));
		this._emit({ type: "thinking_level_changed", level: effectiveLevel });
		void this._extensionRunner.emit({
			type: "thinking_level_select",
			level: effectiveLevel,
			previousLevel,
		});
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(options: ModelMutationOptions = {}): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel, options);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return [...THINKING_LEVEL_OPTIONS];
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(targetModel?: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		// Per-model default takes priority when switching to a model that has one
		if (targetModel) {
			const perModel = this.settingsManager.getModelThinkingLevel(targetModel.provider, targetModel.id);
			if (perModel !== undefined) {
				return perModel;
			}
		}
		return this.settingsManager.getDefaultThinkingLevel() ?? this.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.settingsManager.setFollowUpMode(mode);
	}

	/**
	 * Manually compact the session context.
	 *
	 * This is the manual entry point used by `/compact`, RPC, and extensions. It is
	 * separate from automatic threshold/overflow compaction, which enters through
	 * `_checkCompaction()` and `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * Aborts the current agent operation first. Manual compaction never retries or
	 * continues the interrupted agent turn.
	 *
	 * @param customInstructions Optional instructions for the compaction summary
	 */
	/** The last assistant message of the current context, aborted ones included. */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (message.role === "assistant") return message as AssistantMessage;
		}
		return undefined;
	}

	private _findPersistedMessageEntryId(message: AgentMessage): string | undefined {
		const mapped = this._entryIdsByMessage.get(message);
		if (mapped) return mapped;
		for (const entry of [...this.sessionManager.getBranch()].reverse()) {
			if (entry.type === "message" && entry.message === message) return entry.id;
		}
		return undefined;
	}

	/** Omit the final attempt (answer and its tool results) from context before recovery compaction, persistently. */
	private _omitRecoveryAttempt(message: AssistantMessage, toolResults: AgentMessage[] = []): void {
		const targets = [message, ...toolResults];
		const targetIds = targets.map((target) => this._findPersistedMessageEntryId(target));
		const unresolvedProjectedTarget = targets.some(
			(target, index) => targetIds[index] === undefined && this.agent.state.messages.includes(target),
		);
		if (unresolvedProjectedTarget) {
			throw new Error("Cannot persist recovery omission because a projected message has no source entry");
		}
		for (const targetId of targetIds) {
			if (!targetId) continue;
			const editId = this.sessionManager.appendContextEdit(targetId, null);
			const entry = this.sessionManager.getEntry(editId);
			if (entry) this._announceEntry(entry);
		}
		this._refreshFinalizedContext();
	}

	/**
	 * Pi's automatic compaction check after an answer: context overflow or a recoverable length stop compacts (and
	 * retries when the answer did not complete); otherwise compact when the context passed the threshold. Returns
	 * whether the run should continue.
	 */
	private async _checkCompaction(
		assistantMessage: AssistantMessage,
		skipAbortedCheck = true,
		toolResults: AgentMessage[] = [],
	): Promise<boolean> {
		const settings = this.settingsManager.getCompactionSettings(this.model);
		if (!settings.enabled) return false;
		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;
		const contextWindow = this.model?.contextWindow ?? 0;
		// An overflow error from another model does not trigger compaction for the current one.
		const sameModel =
			this.model && assistantMessage.provider === this.model.provider && assistantMessage.model === this.model.id;
		// A stale pre-compaction usage or error must not retrigger compaction right after one.
		const branch = this.sessionManager.getBranch();
		const compactionEntry = getLatestCompactionEntry(branch);
		const assistantIsFromBeforeCompaction =
			compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
		if (assistantIsFromBeforeCompaction) return false;

		// Automatic cases 1 and 2: context overflow, or a length stop below the model's desired output limit.
		const currentProjection = this.sessionManager.buildSessionProjection();
		const assistantEntryId = this._findPersistedMessageEntryId(assistantMessage);
		const assistantIsProjected =
			assistantEntryId === undefined ||
			currentProjection.entries.some(
				(entry) =>
					entry.sourceEntry.id === assistantEntryId &&
					entry.messages.some((message) => message.role === "assistant"),
			);
		const assistantIndex = assistantEntryId ? branch.findIndex((entry) => entry.id === assistantEntryId) : -1;
		const entriesAfterAssistant = assistantIndex >= 0 ? branch.slice(assistantIndex + 1) : [];
		const hasPostAssistantContextEdit = entriesAfterAssistant.some((entry) => entry.type === "context_edit");
		const latestAssistantEdit = entriesAfterAssistant
			.filter(
				(entry): entry is ContextEditEntry => entry.type === "context_edit" && entry.targetId === assistantEntryId,
			)
			.at(-1);
		const assistantRetainedForExplicitRecovery =
			assistantEntryId === undefined ||
			(!entriesAfterAssistant.some((entry) => entry.type === "compaction") &&
				latestAssistantEdit?.replacement !== null);
		const assistantUsageMatchesProjection = assistantIsProjected && !hasPostAssistantContextEdit;
		const explicitOverflow = assistantMessage.stopReason === "error" && isContextOverflow(assistantMessage);
		const contextOverflow =
			sameModel &&
			((explicitOverflow && assistantRetainedForExplicitRecovery) ||
				(assistantUsageMatchesProjection && isContextOverflow(assistantMessage, contextWindow)));
		const recoverableLength =
			sameModel && assistantIsProjected && isRecoverableLength(assistantMessage, this.model?.maxTokens ?? 0);
		if (contextOverflow || recoverableLength) {
			const willRetry = assistantMessage.stopReason !== "stop";
			// The response completed: compact, but a completed answer cannot be continued.
			if (!willRetry) return await this._runAutoCompaction("overflow", false);
			if (this._overflowRecoveryAttempted) {
				const errorMessage = contextOverflow
					? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
					: "Truncated response recovery failed after one compact-and-retry attempt.";
				await this._notifyCompactionFailed("overflow", false, errorMessage, false);
				return false;
			}
			// Persistently omit the selected final attempt before post-run recovery compaction.
			this._overflowRecoveryAttempted = true;
			this._omitRecoveryAttempt(assistantMessage, toolResults);
			return await this._runAutoCompaction("overflow", willRetry);
		}

		// Case 3: threshold compaction without retry. For error or zero-usage answers, estimate from the last valid usage.
		let contextTokens: number;
		const projection = currentProjection;
		const hasContextEdits = projection.entries.some((entry) => entry.sourceEntry.type === "context_edit");
		const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
		if (hasContextEdits) {
			contextTokens = estimateProjectedContextTokens(projection, branch).tokens;
		} else if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
			const messages = this.agent.state.messages;
			const estimate = estimateContextTokens(messages);
			// Only usage-backed estimates need the stale pre-compaction check.
			if (estimate.lastUsageIndex !== null) {
				const usageMsg = messages[estimate.lastUsageIndex];
				if (
					compactionEntry &&
					usageMsg.role === "assistant" &&
					(usageMsg as AssistantMessage).timestamp <= new Date(compactionEntry.timestamp).getTime()
				) {
					return false;
				}
			}
			contextTokens = estimate.tokens;
		} else {
			contextTokens = directContextTokens;
		}
		if (shouldCompact(contextTokens, contextWindow, settings))
			return await this._runAutoCompaction("threshold", false);
		return false;
	}

	/** Common extension hook and summary request; automatic callers check cancellation before generation. */
	private async _summarizeCompaction(
		preparation: NonNullable<ReturnType<typeof prepareCompaction>>,
		branchEntries: SessionEntry[],
		summarizer: CompactionSummarizer,
		run: CompactionRun,
	): Promise<CompactionResult> {
		let extensionCompaction: CompactionResult | undefined;
		if (this._extensionRunner.hasHandlers("session_before_compact")) {
			const result = (await this._extensionRunner.emit({
				type: "session_before_compact",
				preparation,
				branchEntries,
				customInstructions: run.customInstructions,
				reason: run.reason,
				willRetry: run.willRetry,
				signal: run.signal,
			})) as SessionBeforeCompactResult | undefined;
			if (result?.cancel) {
				run.state.cancelledByExtension = true;
				throw new Error("Compaction cancelled");
			}
			if (result?.compaction) {
				extensionCompaction = result.compaction;
				run.state.fromExtension = true;
			}
		}
		if (run.reason !== "manual") run.signal.throwIfAborted();
		const { model, apiKey, headers, env, checkRequest } = summarizer;
		return (
			extensionCompaction ??
			(await compact(
				preparation,
				model,
				apiKey,
				headers,
				run.customInstructions,
				run.signal,
				resolveCompactionThinkingLevel(
					this.settingsManager.getCompactionThinkingLevel(),
					model,
					this.thinkingLevel,
				),
				this.agent.streamFunction,
				env,
				this.settingsManager.getRetrySettings(),
				this._summarizationRetryCallbacks({ source: "compaction", reason: run.reason }),
				undefined,
				checkRequest,
			))
		);
	}

	/** Persist, refresh, account for usage and notify extensions in the same order for both entry points. */
	private async _saveCompaction(
		generated: CompactionResult,
		run: CompactionRun,
		afterPersist?: () => Promise<void> | undefined,
	): Promise<CompactionResult> {
		const { summary, firstKeptEntryId, tokensBefore, usage, details } = generated;
		const {
			reason,
			willRetry,
			state: { fromExtension },
		} = run;
		const entryId = this.sessionManager.appendCompaction(
			summary,
			firstKeptEntryId,
			tokensBefore,
			details,
			fromExtension,
			usage,
		);
		this._suppressEntryAnnouncement(entryId);
		await this.sessionManager.flush();
		this._refreshFinalizedContext();
		if (afterPersist) await afterPersist();
		const estimatedTokensAfter = _estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);
		const savedCompactionEntry = this.sessionManager.getEntry(entryId);
		if (savedCompactionEntry?.type === "compaction") {
			await this._extensionRunner.emit({
				type: "session_compact",
				compactionEntry: savedCompactionEntry,
				fromExtension,
				reason,
				willRetry,
			});
		}
		return { summary, firstKeptEntryId, tokensBefore, estimatedTokensAfter, usage, details };
	}

	/** End a failed compaction before notifying extensions; callers retain their own busy-state and error policy. */
	private async _notifyCompactionFailed(
		reason: CompactionRun["reason"],
		aborted: boolean,
		errorMessage: string | undefined,
		fromExtension: boolean,
	): Promise<void> {
		this._emit({ type: "compaction_end", reason, result: undefined, aborted, willRetry: false, errorMessage });
		if (this._extensionRunner.hasHandlers("session_compact_failed")) {
			await this._extensionRunner.emit({
				type: "session_compact_failed",
				reason,
				errorMessage,
				aborted,
				willRetry: false,
				fromExtension,
			});
		}
	}

	/**
	 * Threshold or overflow compaction, as pi runs it: pi's cut point, `session_before_compact`, pi's summarizer, and the
	 * compaction entry. Returns whether the run should continue (a retry, or queued work).
	 */
	private async _runAutoCompaction(reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean> {
		const model = this.model;
		const settings = this.settingsManager.getCompactionSettings(model);
		let abortController: AbortController | undefined;
		let started = false;
		const state = { fromExtension: false, cancelledByExtension: false };
		try {
			if (!model) return false;
			const pathEntries = this.sessionManager.getBranch();
			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) return false;
			abortController = new AbortController();
			this._autoCompactionAbortController = abortController;
			started = true;
			this._emit({ type: "compaction_start", reason });
			abortController.signal.throwIfAborted();
			const summarizer = await this._getCompactionSummarizer(model, abortController.signal);
			abortController.signal.throwIfAborted();
			const run: CompactionRun = { reason, willRetry, signal: abortController.signal, state };
			const generated = await this._summarizeCompaction(preparation, pathEntries, summarizer, run);
			abortController.signal.throwIfAborted();
			const result = await this._saveCompaction(generated, run);
			this._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });
			if (willRetry) return true;
			// Auto-compaction can complete while queued work is waiting; continue once so it is delivered.
			return this._hasHeldWork();
		} catch (error) {
			const message = error instanceof Error ? error.message : "compaction failed";
			const aborted = abortController?.signal.aborted === true || state.cancelledByExtension;
			if (started) {
				const errorMessage = aborted
					? undefined
					: reason === "overflow"
						? `Context overflow recovery failed: ${message}`
						: `Auto-compaction failed: ${message}`;
				await this._notifyCompactionFailed(reason, aborted, errorMessage, state.fromExtension);
			}
			return false;
		} finally {
			if (this._autoCompactionAbortController === abortController) this._autoCompactionAbortController = undefined;
		}
	}

	/** Pi's compaction before a run's next turn, when the context passed the threshold. */
	private async _compactBeforeNextTurn(): Promise<void> {
		const model = this.model;
		const settings = this.settingsManager.getCompactionSettings(model);
		if (!settings.enabled || !model || model.contextWindow <= 0) return;
		await this.sessionManager.refresh();
		const projection = this.sessionManager.buildSessionProjection();
		const tokens = estimateProjectedContextTokens(projection, this.sessionManager.getBranch()).tokens;
		if (!shouldCompact(tokens, model.contextWindow, settings)) return;
		await this._runAutoCompaction("threshold", false);
	}

	/**
	 * Manually compact the session context, as pi does: abort the current run, choose pi's cut point, ask
	 * `session_before_compact`, summarize with pi's summarizer, and append the compaction entry. Manual compaction never
	 * continues the interrupted run.
	 *
	 * The request is marked in the session database while it runs; a session reopened after a crash during it compacts
	 * again (see `_resumeManualCompaction`).
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		if (this._promptPreflights.size > 0) throw new Error("Wait for input processing to finish before compacting.");
		if (this._reloadReservation !== undefined)
			throw new Error("Wait for the current reload to finish before compacting.");
		if (this._compactionAbortController || this._branchSummaryAbortController) {
			throw new Error("Wait for the current compaction or tree navigation to finish before compacting.");
		}
		// Reserve synchronously, including the await that stops the previous run.
		const controller = new AbortController();
		this._compactionAbortController = controller;
		const signal = controller.signal;
		const state = { fromExtension: false, cancelledByExtension: false };
		try {
			await this._abort(false, controller);
			signal.throwIfAborted();
			this._emit({ type: "compaction_start", reason: "manual" });
			const model = this.model;
			if (!model) throw new Error(formatNoModelSelectedMessage());
			const settings = this.settingsManager.getCompactionSettings(model);
			const summarizer = await this._getCompactionSummarizer(model, signal);
			const pathEntries = this.sessionManager.getBranch();
			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				if (pathEntries[pathEntries.length - 1]?.type === "compaction") throw new Error("Already compacted");
				throw new Error("Nothing to compact (session too small)");
			}
			await this._engine?.markCompactionPending(customInstructions);

			const run: CompactionRun = { reason: "manual", willRetry: false, signal, customInstructions, state };
			const generated = await this._summarizeCompaction(preparation, pathEntries, summarizer, run);
			if (signal.aborted) throw new Error("Compaction cancelled");
			const compactionResult = await this._saveCompaction(generated, run, () =>
				this._engine?.clearCompactionPending(),
			);
			// compaction_end listeners may submit queued prompts, so expose idle state before notifying them.
			this._compactionAbortController = undefined;
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: compactionResult,
				aborted: false,
				willRetry: false,
			});
			return compactionResult;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const aborted = signal.aborted || state.cancelledByExtension;
			const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
			await this._engine?.clearCompactionPending().catch(() => undefined);
			this._compactionAbortController = undefined;
			await this._notifyCompactionFailed("manual", aborted, errorMessage, state.fromExtension);
			throw error;
		} finally {
			if (this._compactionAbortController === controller) this._compactionAbortController = undefined;
		}
	}

	/** Compact again a manual compaction a crash interrupted; a compaction already written only clears the mark. */
	private async _resumeManualCompaction(engine: DurableEngine): Promise<void> {
		const pending = await engine.compactionPending();
		if (pending === undefined) return;
		const last = this.sessionManager.getBranch().at(-1);
		if (last?.type === "compaction") {
			await engine.clearCompactionPending();
			return;
		}
		this._resumedCompaction = this.compact(pending.instructions)
			.then(() => undefined)
			.catch((error: unknown) => {
				this._extensionRunner.emitError({
					extensionPath: "<runtime>",
					event: "compaction",
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => {
				this._resumedCompaction = undefined;
			});
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		this._compactionAbortController?.abort();
		this._autoCompactionAbortController?.abort();
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}

		this._applyExtensionBindings(this._extensionRunner);
		await this.waitForReadState();
		await this._extensionRunner.emit(this._sessionStartEvent);
		// session_start handlers may send messages through void APIs; they are written before binding completes.
		await this._settleAdmissions();
		// An existing session's interrupted work resumes now that extensions saw session_start.
		if (this._engineOpened()) await this._engineOrThrow();
		await this.extendResourcesFromExtensions(this._sessionStartEvent.reason === "reload" ? "reload" : "startup");
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this._extensionRunner.emitResourcesDiscover(
			this._cwd,
			reason,
		);

		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this._rebuildSystemPrompt(this.getActiveToolNames());
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = entry.extensionPath.startsWith("<") ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (extensionPath.startsWith("<")) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this._extensionUIContext, this._extensionMode);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this.agent.state.model = refreshedModel;
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					this._trackDelivery(this.sendCustomMessage(message, options), "send_message");
				},
				sendUserMessage: (content, options) => {
					let admit = (): void => {};
					const admission = new Promise<void>((resolve) => {
						admit = resolve;
					});
					this._trackDelivery(
						this._sendUserMessage(content, options, () => admit()),
						"send_user_message",
						admission,
					);
				},
				appendEntry: (customType, data) => {
					const entryId = this.sessionManager.appendCustomEntry(customType, data);
					const entry = this.sessionManager.getEntry(entryId);
					if (entry) this._announceEntry(entry);
				},
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				setActiveTools: (toolNames) => this.setActiveToolsByName(toolNames),
				refreshTools: () => this._refreshToolRegistry(),
				getCommands,
				setModel: async (model) => {
					if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
			},
			{
				getModel: () => this.model,
				getScopedModels: () => this._scopedModels,
				isIdle: () => this.isIdle,
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				getSignal: () => this._durableSignal,
				abort: () => {
					if (this._extensionAbortHandler) {
						this._extensionAbortHandler();
						return;
					}
					void this.abort();
				},
				hasPendingMessages: () => this.pendingMessageCount > 0,
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsage(),
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.compact(options?.customInstructions);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
				getSystemPromptOptions: () => this._baseSystemPromptOptions,
				getToolCallMemo: (toolCallId) => this._engine?.toolCallMemo(toolCallId),
			},
			{
				registerProvider: (name, config) => {
					this._modelRuntime.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				registerNativeProvider: (provider) => {
					this._modelRuntime.registerNativeProvider(provider);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRuntime.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	private _isActivatedOnRegistration(name: string): boolean {
		const exposure = this._getToolExposure(name);
		return (
			(exposure === "direct" || exposure === "model-only") &&
			this._toolDefinitions.get(name)?.definition.defaultActive !== false
		);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		const previouslyActivatedOnRegistration = new Set(
			[...this._toolRegistry.keys()].filter((name) => this._isActivatedOnRegistration(name)),
		);
		const previousActiveToolNames = this.getActiveToolNames();
		const allowedToolNames = this._allowedToolNames;
		const excludedToolNames = this._excludedToolNames;
		const isAllowedTool = (name: string): boolean =>
			(!allowedToolNames || allowedToolNames.has(name)) && !excludedToolNames?.has(name);

		const registeredTools = this._extensionRunner.getAllRegisteredTools();
		const allCustomTools = [
			...registeredTools,
			...this._customTools.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			})),
		].filter((tool) => isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries())
				.filter(([name]) => isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`<builtin:${name}>`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this._toolDefinitions = definitionRegistry;
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const runner = this._extensionRunner;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const wrappedBuiltInTools = wrapRegisteredTools(
			Array.from(this._baseToolDefinitions.values())
				.filter((definition) => isAllowedTool(definition.name))
				.map((definition) => ({
					definition,
					sourceInfo: createSyntheticSourceInfo(`<builtin:${definition.name}>`, { source: "builtin" }),
				})),
			runner,
		);

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		this._toolRegistry = toolRegistry;

		const nextActiveToolNames = (
			options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
		).filter((name) => isAllowedTool(name));

		if (allowedToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				const exposure = this._getToolExposure(toolName);
				if (allowedToolNames.has(toolName) && (exposure === "direct" || exposure === "model-only")) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				if (this._isActivatedOnRegistration(tool.name)) nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (!previouslyActivatedOnRegistration.has(toolName) && this._isActivatedOnRegistration(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}

		nextActiveToolNames.push(...this._pendingToolNames);
		this._setActiveTools([...new Set(nextActiveToolNames)]);
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const webSearch = this.settingsManager.getWebSearchSettings();
		const toolsOptions: ToolsOptions = {
			read: { autoResizeImages },
			bash: { commandPrefix: shellCommandPrefix, shellPath },
			web_search: {
				provider: webSearch?.provider,
				endpoint: webSearch?.endpoint,
				apiKey: webSearch?.apiKey,
				defaultResults: webSearch?.numResults,
			},
			readState: this._readState,
		};
		const baseToolDefinitions = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, toolsOptions);

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		const extensionsResult = this._resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			new ModelRegistry(this._modelRuntime),
		);
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: [...DEFAULT_ACTIVE_TOOL_NAMES];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		if (this.isStreaming || this._promptPreflights.size > 0) {
			throw new Error("Wait for the current response to finish before reloading.");
		}
		if (this.isCompacting) throw new Error("Wait for compaction to finish before reloading.");
		if (this._reloadReservation !== undefined)
			throw new Error("Wait for the current reload to finish before reloading.");
		const reservation = {};
		this._reloadReservation = reservation;
		try {
			await this._reloadRuntime(options);
		} finally {
			if (this._reloadReservation === reservation) this._reloadReservation = undefined;
		}
	}

	private async _reloadRuntime(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		const oldRunner = this._extensionRunner;
		const previousFlagValues = oldRunner.getFlagValues();
		const previousToolNames = this.getActiveToolNames();
		await emitSessionShutdownEvent(oldRunner, { type: "session_shutdown", reason: "reload" });
		oldRunner.invalidate();
		const previousDefaults = new Set(this.settingsManager.getDefaultTools() ?? DEFAULT_ACTIVE_TOOL_NAMES);
		await this.settingsManager.reload();
		this.syncQueueModesFromSettings();
		resetApiProviders();
		// The RPC owner's event sink is a binding of the session, not of one extension runtime: a reload builds a
		// fresh runtime, and without the sink every later `pi.emitRpcEvent` (nek.state, subagents, MCP) is dropped.
		const emitRpcEvent = this._resourceLoader.getExtensions().runtime.emitRpcEvent;
		await this._resourceLoader.reload();
		if (emitRpcEvent) this._resourceLoader.getExtensions().runtime.emitRpcEvent = emitRpcEvent;
		this._buildRuntime({
			activeToolNames: [
				...previousToolNames,
				...(this._usesDefaultTools
					? (this.settingsManager.getDefaultTools() ?? DEFAULT_ACTIVE_TOOL_NAMES).filter(
							(name) => !previousDefaults.has(name),
						)
					: []),
			],
			flagValues: previousFlagValues,
			includeAllExtensionTools: true,
		});
		this._pendingToolNames = new Set(previousToolNames.filter((name) => !this._toolRegistry.has(name)));
		this._restoredToolNames = new Set(previousToolNames);
		await this._restoreReadStateFromBranch();

		const hasBindings =
			this._extensionUIContext ||
			this._extensionCommandContextActions ||
			this._extensionShutdownHandler ||
			this._extensionErrorListener;
		if (hasBindings) {
			await options?.beforeSessionStart?.();
			// The new runtime is installed and bound; startup handlers may legitimately submit input.
			this._reloadReservation = undefined;
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			await this.extendResourcesFromExtensions("reload");
		}
	}

	/**
	 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
	 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
	 * stream drop no longer fails the whole operation. `source` carries the context
	 * the TUI needs to render the retry and recreate the underlying indicator.
	 */
	private _summarizationRetryCallbacks(
		source: { source: "branchSummary" } | { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	/**
	 * Cancel in-progress retry.
	 */
	/** Cancel a pending automatic retry: the run stops and reports "Retry cancelled". */
	abortRetry(): void {
		if (this._retryAbortController === undefined) return;
		this._retryAbortController.abort();
		this._retryCancelled = true;
		if (this._engineOpened()) void this._engineOrThrow().then((engine) => engine.abort());
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.id Optional identifier included in bash execution update events
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
	): Promise<BashResult> {
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		try {
			const result = await executeBashWithOperations(
				resolvedCommand,
				this.sessionManager.getCwd(),
				options?.operations ?? createLocalBashOperations({ shellPath }),
				{
					onChunk: (delta) => {
						onChunk?.(delta);
						this._emit({ type: "bash_execution_update", id: options?.id, delta });
					},
					signal: abortController.signal,
				},
			);

			this.recordBashResult(command, result, options);
			return result;
		} finally {
			this._bashAbortControllers.delete(abortController);
		}
	}

	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;
		for (const message of this._pendingBashMessages) this.sessionManager.appendMessage(message);
		this._pendingBashMessages = [];
		this._refreshFinalizedContext();
	}

	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			this.sessionManager.appendMessage(bashMessage);
			this._refreshFinalizedContext();
		}
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const abortController of [...this._bashAbortControllers]) {
			abortController.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this.sessionManager.appendSessionInfo(name);
		const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
		this._emit(event);
		void this._extensionRunner.emit(event);
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		if (this.isStreaming || this._promptPreflights.size > 0) {
			throw new Error("Wait for the current response to finish before navigating the session tree.");
		}
		if (this._reloadReservation !== undefined)
			throw new Error("Wait for the current reload to finish before navigating the session tree.");
		if (this.isCompacting) {
			throw new Error(
				"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
			);
		}

		const oldLeafId = this.sessionManager.getLeafId();

		// No-op if already at target
		if (targetId === oldLeafId) {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}

		// Collect entries to summarize (from old leaf to common ancestor)
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			targetId,
		);

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// This navigation owns its controller until the selected context is fully installed.
		const controller = new AbortController();
		this._branchSummaryAbortController = controller;

		try {
			let extensionSummary: { summary: string; details?: unknown; usage?: Usage } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._extensionRunner.hasHandlers("session_before_tree")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_tree",
					preparation,
					signal: controller.signal,
				})) as SessionBeforeTreeResult | undefined;

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			let summaryUsage: Usage | undefined;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const model = this.model!;
				const {
					model: requestModel,
					apiKey,
					headers,
					env,
				} = await this._getSummarizationRequestAuth(model, controller.signal);
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const result = await generateBranchSummary(entriesToSummarize, {
					model: requestModel,
					apiKey,
					headers,
					env,
					signal: controller.signal,
					thinkingLevel: this.thinkingLevel,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					streamFn: this.agent.streamFunction,
					retry: this.settingsManager.getRetrySettings(),
					callbacks: this._summarizationRetryCallbacks({ source: "branchSummary" }),
				});
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryUsage = result.usage;
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
				};
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
				summaryUsage = extensionSummary.usage;
			}

			if (controller.signal.aborted) return { cancelled: true, aborted: true };

			// Determine the new leaf position based on target type
			let newLeafId: string | null;
			let editorText: string | undefined;

			if (targetEntry.type === "message" && targetEntry.message.role === "user") {
				// User message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText = contentText(targetEntry.message.content, "");
			} else if (targetEntry.type === "custom_message") {
				// Custom message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText = contentText(targetEntry.content, "");
			} else {
				// Non-user message: leaf = selected node
				newLeafId = targetId;
			}

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
					summaryUsage,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			await this._restoreReadStateFromBranch();
			// Update finalized context from the canonical session projection.
			this._refreshFinalizedContext();
			this._restoreToolsFromTranscript();

			// Context is installed. session_tree handlers may now prompt or navigate again.
			this._branchSummaryAbortController = undefined;
			await this._extensionRunner.emit({
				type: "session_tree",
				newLeafId: this.sessionManager.getLeafId(),
				oldLeafId,
				summaryEntry,
				fromExtension: summaryText ? fromExtension : undefined,
			});

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} catch (error) {
			if (controller.signal.aborted) return { cancelled: true, aborted: true };
			throw error;
		} finally {
			if (this._branchSummaryAbortController === controller) this._branchSummaryAbortController = undefined;
		}
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = contentText(entry.message.content, "");
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	/**
	 * Get session statistics. Aggregates over ALL session entries (including
	 * history that was compacted away), so token/cost totals reflect what was
	 * actually billed across the session.
	 */
	getSessionStats(): SessionStats {
		let userMessages = 0;
		let assistantMessages = 0;
		let toolResults = 0;
		let totalMessages = 0;
		let toolCalls = 0;
		const usageTotals = createUsageTotals();

		for (const entry of this.sessionManager.getEntries()) {
			if (entry.type === "usage") {
				addUsageToTotals(usageTotals, entry.usage);
			} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
				addUsageToTotals(usageTotals, entry.usage);
			}
			if (entry.type !== "message") continue;
			totalMessages++;
			const message = entry.message;
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
				if (message.usage) {
					addUsageToTotals(usageTotals, message.usage);
				}
			} else if (message.role === "assistant") {
				assistantMessages++;
				const assistantMsg = message as AssistantMessage;
				if (Array.isArray(assistantMsg.content)) {
					toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
				}
				addUsageToTotals(usageTotals, assistantMsg.usage);
			}
		}

		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages,
			tokens: {
				input: usageTotals.input,
				output: usageTotals.output,
				cacheRead: usageTotals.cacheRead,
				cacheWrite: usageTotals.cacheWrite,
				total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
			},
			cost: usageTotals.cost,
			contextUsage: this.getContextUsage(),
		};
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this.model;
		if (!model) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;

		// Derived from the branch alone: reuse it until the session tree or the context window changes.
		const manager = this.sessionManager;
		const revision = manager.getRevision();
		const cached = this._contextUsageCache;
		if (cached?.manager === manager && cached.revision === revision && cached.contextWindow === contextWindow)
			return { ...cached.usage };
		const usage = this._computeContextUsage(contextWindow);
		this._contextUsageCache = { manager, revision, contextWindow, usage };
		return { ...usage };
	}

	private _computeContextUsage(contextWindow: number): ContextUsage {
		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// If no such assistant exists, context token count is unknown until the next LLM response.
		const projection = this.sessionManager.buildSessionProjection();
		const branch = this.sessionManager.getBranch();
		const latestCompaction = getLatestCompactionEntry(branch);

		if (latestCompaction) {
			const projectedAssistants = new Set(
				projection.entries.flatMap((entry) =>
					entry.messages.some(
						(message) =>
							message.role === "assistant" &&
							message.stopReason !== "aborted" &&
							message.stopReason !== "error" &&
							calculateContextTokens(message.usage) > 0,
					)
						? [entry.sourceEntry.id]
						: [],
				),
			);
			const compactionIndex = branch.findIndex((entry) => entry.id === latestCompaction.id);
			const hasPostCompactionUsage = branch
				.slice(compactionIndex + 1)
				.some((entry) => projectedAssistants.has(entry.id));
			if (!hasPostCompactionUsage) return { tokens: null, contextWindow, percent: null };
		}

		const estimate = estimateProjectedContextTokens(projection, branch);
		const percent = (estimate.tokens / contextWindow) * 100;

		return {
			tokens: estimate.tokens,
			contextWindow,
			percent,
		};
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @param options Optional export presentation settings
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string, options: { themeName?: string } = {}): Promise<string> {
		const themeName = [options.themeName, this.settingsManager.getTheme()].find(
			(candidate) => candidate !== undefined && getThemeByName(candidate) !== undefined,
		);

		// Create tool renderer if we have an extension runner (for custom tool HTML rendering)
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolDefinition: (name) => this.getToolDefinition(name),
			theme,
			cwd: this.sessionManager.getCwd(),
		});

		return await exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			themeName,
			toolRenderer,
		});
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		return exportSessionToJsonl(this.sessionManager, outputPath);
	}

	/**
	 * Ask the current model to describe what went wrong in this session for a bug report.
	 * Used when the user declines to share the transcript itself.
	 */
	async summarizeForBugReport(options: { hint?: string; signal: AbortSignal }): Promise<string> {
		const model = this.model;
		if (!model) {
			throw new Error("No model selected");
		}
		const { model: requestModel, apiKey, headers, env } = await this._getSummarizationRequestAuth(model);
		return generateBugReportSummary({
			messages: this.messages,
			hint: options.hint,
			model: requestModel,
			apiKey,
			headers,
			env,
			signal: options.signal,
			thinkingLevel: this.thinkingLevel,
			streamFn: this.agent.streamFunction,
			retry: this.settingsManager.getRetrySettings(),
			sessionId: this.sessionId,
		});
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of last assistant message.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.messages
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip aborted messages with no content
				if (msg.stopReason === "aborted" && msg.content.length === 0) return false;
				return true;
			});

		if (!lastAssistant) return undefined;

		let text = "";
		for (const content of (lastAssistant as AssistantMessage).content) {
			if (content.type === "text") {
				text += content.text;
			}
		}

		return text.trim() || undefined;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options);
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}
