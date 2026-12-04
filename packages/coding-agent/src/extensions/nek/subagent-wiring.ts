import { getAgentDir } from "../../config.ts";
import type { AgentSession } from "../../core/agent-session.ts";
import type {
	AgentBeforeSettleEvent,
	BoundaryResult,
	CustomMessageEntryDraft,
	ExtensionAPI,
	ExtensionContext,
} from "../../core/extensions/types.ts";
import { type MentionTarget, withMentionCompletions } from "../../modes/interactive/mention-autocomplete.ts";
import { createNekExtension, type NekRuntime } from "./index.ts";
import { completionNotice, SUBAGENTS_SECTION, subagentsSection } from "./prompts/subagent.ts";
import { rpcString } from "./rpc-params.ts";
import { BUILTIN_AGENT_TYPES, describeAgentTypes, discoverAgentTypes, findAgentType } from "./services/agent-types.ts";
import { childToolNames, createChildSession, modelRef, readChildTranscript } from "./services/child-session.ts";
import { SubagentRegistry } from "./services/subagent-registry.ts";
import { todosAreActive } from "./state/session-state.ts";
import { findBranchSubagentRecord, toRpcSubagentRecord } from "./state/subagents.ts";
import { createAwaitToolDefinition } from "./tools/await.ts";
import { createStopSubagentToolDefinition } from "./tools/stop-subagent.ts";
import {
	type BranchSubagent,
	type ChildSessionRequest,
	createSubagentToolDefinition,
	DEFAULT_AGENT_TYPE,
	forceReadonlyFor,
} from "./tools/subagent.ts";
import type { AgentType, SubagentNoticeData, SubagentRecord } from "./types.ts";
import { applySubagentWidget, renderSubagentNotice, SUBAGENT_NOTICE_TYPE, showSubagents } from "./ui/subagent-view.ts";

/** Subagent wiring of one root nek instance. */
export interface SubagentWiring {
	pi: ExtensionAPI;
	nek: NekRuntime;
	/** Built-in, user, and project types; rediscovered on every session_start. */
	agentTypes: readonly AgentType[];
	/** Scoped models (`provider/id`) listed as model overrides in the `subagents` section; set on session_start. */
	models: readonly string[];
	/** The `subagents` section text for these types and models; rebuilt only after session_start changed them. */
	section: string | undefined;
	/** Created on first use with the loaded config; process-scoped, disposed on session_shutdown. */
	registry: SubagentRegistry | undefined;
	/** Latest context, used by background completions that arrive outside any event. */
	ctx: ExtensionContext | undefined;
	/** Per-subagent event throttle state; retained records are bounded by SubagentConfig.maxRetained. */
	lastRpcEventAt: Map<string, number>;
	rpcTimers: Map<string, ReturnType<typeof setTimeout>>;
	/**
	 * Start of the parent's current run (`Date.now()`); aborting the run stops the subagents launched since. A run
	 * resumed after a restart announces no `agent_start`, so session_start sets it too.
	 */
	runStartedAt: number;
}

function registerSubagentRpcHandlers(wiring: SubagentWiring): void {
	const { pi } = wiring;
	pi.registerRpcHandler("nek.stop_subagent", async (params) => {
		const id = rpcString(params, "id", "nek.stop_subagent");
		const registry = getRegistry(wiring);
		const record = registry.get(id);
		if (!record) throw new Error(`Unknown subagent ${id}.`);
		await registry.abort(id);
		return { status: record.status };
	});
	pi.registerRpcHandler("nek.get_subagent_transcript", (params) => {
		const id = rpcString(params, "id", "nek.get_subagent_transcript");
		return { messages: getRegistry(wiring).transcript(id) };
	});
	pi.registerRpcHandler("nek.list_agent_types", () => ({
		types: wiring.agentTypes.map((type) => ({
			name: type.name,
			description: type.description,
			source: type.source,
			readonly: type.readonly,
			background: type.background,
			autonomous: type.autonomous,
			...(type.model === undefined ? {} : { model: type.model }),
			...(type.thinking === undefined ? {} : { thinking: type.thinking }),
		})),
	}));
}

/**
 * Wire Cursor-style subagents into a root session (plan.md section 7): the subagent and await tools, the background
 * completion notice (idle: new turn, or next submission in plan mode; running: `agent_before_settle`), `/subagents`, the
 * `nek.subagent_notice` renderer, the running-subagent status, and disposal on shutdown. Register before the todo guard so
 * notices are appended before the open-todos reminder.
 */
export function registerSubagents(pi: ExtensionAPI, nek: NekRuntime): void {
	const wiring: SubagentWiring = {
		pi,
		nek,
		agentTypes: BUILTIN_AGENT_TYPES,
		models: [],
		section: undefined,
		registry: undefined,
		ctx: undefined,
		lastRpcEventAt: new Map(),
		rpcTimers: new Map(),
		runStartedAt: Date.now(),
	};
	nek.getSubagents = () => wiring.registry?.list() ?? [];
	nek.emitSubagent = (record) => {
		try {
			pi.emitRpcEventLazy("nek.subagent", () => toRpcSubagentRecord(record));
		} catch (error) {
			// A final throttle timer can race session disposal after the extension runtime is invalidated.
			if (!(error instanceof Error) || !error.message.startsWith("This extension ctx is stale")) throw error;
		}
	};
	registerSubagentTool(wiring);
	// await and stop_subagent do not depend on the agent types: registered once.
	pi.registerTool(
		createAwaitToolDefinition({
			getRegistry: () => getRegistry(wiring),
			findBranchSubagent: (id, ctx) => findBranchSubagentRecord(ctx.sessionManager.getBranch(), id),
		}),
	);
	pi.registerTool(createStopSubagentToolDefinition({ getRegistry: () => getRegistry(wiring) }));
	registerSubagentRpcHandlers(wiring);
	pi.registerMessageRenderer<SubagentNoticeData>(SUBAGENT_NOTICE_TYPE, renderSubagentNotice);
	pi.registerCommand("subagents", {
		description: "List subagents; cancel one or show its result",
		handler: (_args, ctx) => showSubagents(ctx, getRegistry(wiring)),
	});
	pi.registerCommand("agents", {
		description: "List available subagent presets",
		handler: async (_args, ctx) => {
			ctx.ui.notify(describeAgentTypes(wiring.agentTypes), "info");
		},
	});
	pi.on("session_start", (_event, ctx) => onSessionStart(wiring, ctx));
	// Types and models change only on session_start, so the section stays byte-identical for the whole session.
	pi.on("before_agent_start", (event) => {
		wiring.section ??= subagentsSection(describeAgentTypes(wiring.agentTypes), wiring.models);
		event.systemPromptOptions.sections[SUBAGENTS_SECTION] = wiring.section;
	});
	pi.on("input_queued", (event) => {
		if (event.behavior === "steer" && event.source !== "extension") wiring.registry?.interruptWaits();
	});
	pi.on("agent_before_settle", (event, ctx) => {
		wiring.ctx = ctx;
		return settleNotices(wiring, event);
	});
	pi.on("agent_start", () => {
		wiring.runStartedAt = Date.now();
	});
	pi.on("agent_settled", (event, ctx) => {
		wiring.ctx = ctx;
		if (event.outcome === "aborted") stopRunSubagents(wiring, ctx);
		deliverIdleNotices(wiring);
	});
	pi.on("session_shutdown", async () => {
		const registry = wiring.registry;
		wiring.registry = undefined;
		wiring.ctx = undefined;
		for (const timer of wiring.rpcTimers.values()) clearTimeout(timer);
		wiring.rpcTimers.clear();
		wiring.lastRpcEventAt.clear();
		await registry?.disposeAll();
	});
}

/**
 * The user aborted the parent run (Escape, or a mode change while it ran): stop every subagent that run launched,
 * background ones included, as a foreground call's abort signal already does. Not awaited, so settlement is not held
 * up by a child that is slow to stop; a failure is reported.
 */
function stopRunSubagents(wiring: SubagentWiring, ctx: ExtensionContext): void {
	const registry = wiring.registry;
	if (!registry) return;
	void registry.abortLaunchedSince(wiring.runStartedAt).catch((error: unknown) => {
		const message = `Could not stop the subagents of the aborted run: ${error instanceof Error ? error.message : String(error)}`;
		if (ctx.hasUI) ctx.ui.notify(message, "error");
		else console.error(message);
	});
}

function onSessionStart(wiring: SubagentWiring, ctx: ExtensionContext): void {
	wiring.ctx = ctx;
	wiring.runStartedAt = Date.now();
	const discovery = discoverAgentTypes(getAgentDir(), ctx.cwd, ctx.isProjectTrusted());
	wiring.agentTypes = discovery.types;
	if (discovery.errors.length > 0 && ctx.hasUI) {
		ctx.ui.notify(`Some subagent definitions could not be loaded:\n${discovery.errors.join("\n")}`, "warning");
	}
	wiring.models = ctx.scopedModels.map((scoped) => modelRef(scoped.model));
	wiring.section = undefined;
	registerSubagentTool(wiring);
	// The UI drops extension autocomplete wrappers whenever the session is replaced or reloaded, so add it per session.
	ctx.ui.addAutocompleteProvider((current) =>
		withMentionCompletions(current, () => agentMentionTargets(wiring.agentTypes)),
	);
}

/** `@agent:<type>` completion targets, in the order of the `subagents` section. */
function agentMentionTargets(types: readonly AgentType[]): MentionTarget[] {
	return types.map((type) => ({ kind: "agent", name: type.name, description: type.description }));
}

/** (Re)register the subagent tool; re-registering it validates against the current types. */
function registerSubagentTool(wiring: SubagentWiring): void {
	const { pi, nek } = wiring;
	pi.registerTool(
		createSubagentToolDefinition({
			agentTypes: wiring.agentTypes,
			getRegistry: () => getRegistry(wiring),
			getMode: () => nek.session.mode,
			createSession: (request, ctx) => createSubagentSession(wiring, request, ctx),
			recordSpawn: ({ id, sessionFile }) => {
				if (sessionFile)
					pi.appendEntry("nek.subagent_spawn", { subagentSessionId: id, subagentSessionFile: sessionFile });
			},
			findBranchSubagent,
			restrictTools: (session, type, forceReadonly) =>
				session.setActiveToolsByName(childToolNames(type, forceReadonly)),
		}),
	);
}

function getRegistry(wiring: SubagentWiring): SubagentRegistry {
	wiring.registry ??= new SubagentRegistry(
		wiring.nek.config.subagent,
		() => deliverIdleNotices(wiring),
		(record, activity) => onSubagentChange(wiring, record, activity),
		{ reopenSession: (record) => reopenSubagentSession(wiring, record), readTranscript: readChildTranscript },
	);
	return wiring.registry;
}

/**
 * Reopen the saved session of a child the registry closed once the parent read its result, to resume it. The child
 * keeps the model it ran with, as its open session would have; the resume restricts its tools to the current mode.
 */
function reopenSubagentSession(wiring: SubagentWiring, record: SubagentRecord): Promise<AgentSession> {
	const ctx = wiring.ctx;
	if (!ctx || record.sessionFile === undefined) throw new Error(`Subagent ${record.id} cannot be reopened.`);
	const type = findAgentType(wiring.agentTypes, record.type) ?? findAgentType(wiring.agentTypes, DEFAULT_AGENT_TYPE);
	if (!type) throw new Error(`Unknown subagent_type "${record.type}".`);
	const forceReadonly = forceReadonlyFor({ getMode: () => wiring.nek.session.mode }, type);
	return createSubagentSession(wiring, { type, model: undefined, forceReadonly, resumeFile: record.sessionFile }, ctx);
}

function createSubagentSession(
	wiring: SubagentWiring,
	request: ChildSessionRequest,
	ctx: ExtensionContext,
): Promise<AgentSession> {
	const extension = createNekExtension({
		role: "subagent",
		config: wiring.nek.config,
		instructions: request.type.instructions,
	});
	return createChildSession({
		parentCtx: ctx,
		type: request.type,
		model: request.model,
		thinkingLevel: request.type.thinking ?? (request.model ? wiring.pi.getThinkingLevel() : undefined),
		forceReadonly: request.forceReadonly,
		agentDir: getAgentDir(),
		extension,
		resumeFile: request.resumeFile,
	});
}

/** The latest saved child identity on this branch, shared with await's historical lookup. */
function findBranchSubagent(id: string, ctx: ExtensionContext): BranchSubagent | undefined {
	const record = findBranchSubagentRecord(ctx.sessionManager.getBranch(), id);
	if (!record?.sessionFile) return undefined;
	return { description: record.description, type: record.type, sessionFile: record.sessionFile };
}

/** The completion notice of a finished child: delivered at a boundary as an entry, or while idle as a message. */
function noticeMessage(record: SubagentRecord) {
	return {
		customType: SUBAGENT_NOTICE_TYPE,
		content: completionNotice(record),
		display: true,
		details: { subagent: { ...record } } satisfies SubagentNoticeData,
	};
}

function noticeDraft(record: SubagentRecord): CustomMessageEntryDraft {
	return { type: "custom_message", ...noticeMessage(record) };
}

/**
 * `agent_before_settle`: append a notice per unobserved finished subagent. The run continues only in agent mode after a
 * completed run; plan mode never starts automatic work (Codex), and an aborted run stays stopped.
 */
function settleNotices(wiring: SubagentWiring, event: AgentBeforeSettleEvent): BoundaryResult | undefined {
	const done = wiring.registry?.drainUnobserved() ?? [];
	if (done.length === 0) return undefined;
	const proceed =
		event.outcome === "completed" &&
		wiring.nek.session.mode !== "plan" &&
		wiring.nek.automaticWorkAllowed &&
		todosAreActive(wiring.nek.session);
	return { entries: [...event.entries, ...done.map(noticeDraft)], continue: event.continue || proceed };
}

/**
 * Deliver finished background results while the parent is idle: a new turn in agent mode, or attached to the next
 * submission in plan mode. While the parent runs, `agent_before_settle` picks them up instead.
 */
function deliverIdleNotices(wiring: SubagentWiring): void {
	const ctx = wiring.ctx;
	if (!wiring.registry || !ctx?.isIdle()) return;
	const defer =
		wiring.nek.session.mode === "plan" || !wiring.nek.automaticWorkAllowed || !todosAreActive(wiring.nek.session);
	for (const record of wiring.registry.drainUnobserved()) {
		wiring.pi.sendMessage<SubagentNoticeData>(
			noticeMessage(record),
			defer ? { deliverAs: "nextTurn" } : { triggerTurn: true },
		);
	}
}

/**
 * Publish one subagent update (widget, `nek.state`, `nek.subagent`). Activity-only updates of a child are merged into
 * at most one per 100 ms window, before any of that work; status, usage, and detach changes publish at once and carry
 * the latest activity with them.
 */
function onSubagentChange(wiring: SubagentWiring, record: SubagentRecord, activity: boolean): void {
	if (activity) {
		const wait = (wiring.lastRpcEventAt.get(record.id) ?? 0) + 100 - Date.now();
		if (wait > 0) {
			if (!wiring.rpcTimers.has(record.id)) {
				wiring.rpcTimers.set(
					record.id,
					setTimeout(() => publishSubagent(wiring, record), wait),
				);
			}
			return;
		}
	}
	publishSubagent(wiring, record);
}

function publishSubagent(wiring: SubagentWiring, record: SubagentRecord): void {
	clearTimeout(wiring.rpcTimers.get(record.id));
	wiring.rpcTimers.delete(record.id);
	// A finished child publishes nothing more until it runs again: forget its window.
	if (record.status === "running") wiring.lastRpcEventAt.set(record.id, Date.now());
	else wiring.lastRpcEventAt.delete(record.id);
	syncSubagentStatus(wiring);
	wiring.nek.emitState();
	wiring.nek.emitSubagent(record);
}

/** Refresh the running-subagent widget above the editor; removes it when nothing is running in the background. */
function syncSubagentStatus(wiring: SubagentWiring): void {
	const ctx = wiring.ctx;
	if (!ctx?.hasUI || !wiring.registry) return;
	applySubagentWidget(ctx.ui, wiring.registry.list(), ctx.ui.theme);
}
