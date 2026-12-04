import { type Context, copyJson, type Draft, type JsonValue } from "@earendil-works/chord";
import type {
	Api,
	AssistantMessage,
	DeferredHandle,
	Message,
	Model,
	ModelThinkingLevel,
	SimpleStreamOptions,
	ToolCall,
} from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError, retryDelayMs } from "@earendil-works/pi-ai/utils/retry";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { AssistantEntry, ResetEntry, SystemEntry, UserEntry } from "../entries.ts";
import type { ExecutionEnv } from "../env/index.ts";
import { defineTask } from "../tasks.ts";
import type {
	ConversationId,
	EntryDraft,
	EntryId,
	NextTaskState,
	SubmissionId,
	TaskId,
	TaskRuntime,
	Tx,
	TypedEntry,
} from "../types.ts";
import { addTools } from "./agent.ts";
import { createCompaction, estimateContext, selectCut } from "./compaction.ts";
import { applyBoundary, type Boundary, prepareBoundary } from "./inbox.ts";
import { endRun, LiveDoc, type LiveState, type ToolSlot } from "./live.ts";
import { PartialChanges } from "./partial-changes.ts";
import { planSystemEntries, renderSections, replaySections } from "./prompt.ts";
import { ensureProviderSessionId } from "./provider.ts";
import { appendToolResult, hostToolError, ToolTask, type ToolTaskResult } from "./tool.ts";
import type {
	CompactionPolicy,
	CompactionResult,
	ContextView,
	ConversationStreamOptions,
	GenerationHooks,
	ModelRef,
	PromptInput,
	ToolControl,
	UserInput,
	YieldDecision,
} from "./types.ts";
import { recordUsage } from "./usage.ts";

export type GenerationInput = {
	/** nek: set on a run's next turn; `steered` when the boundary that handed over placed queued input. */
	readonly next?: { readonly steered: boolean };
};

export type GenerationCheckpoint =
	| {
			phase: "prepare";
			attempt: number;
			/** The blocking compaction this generation waited for; it starts no other compaction (spec §8.3). */
			compacted?: TaskId<CompactionResult>;
			/** Error text of the overflow that started `compacted`; checked once when `prepare` resumes. */
			overflow?: string;
	  }
	| {
			phase: "request";
			attempt: number;
			compacted?: TaskId<CompactionResult>;
			model: ModelRef;
			thinkingLevel: ModelThinkingLevel;
			/** The settings' request options when preparation committed; a resend after recovery uses them unchanged. */
			streamOptions: ConversationStreamOptions;
			/** Newest entry included in the request. */
			cutoff: EntryId;
	  }
	| { phase: "retry"; attempt: number; compacted?: TaskId<CompactionResult>; until: number }
	| {
			phase: "poll";
			attempt: number;
			compacted?: TaskId<CompactionResult>;
			model: ModelRef;
			cutoff: EntryId;
			handle: DeferredHandle;
			pollAt: number;
	  }
	| {
			/** nek: the final answer is committed; its `onYield` decision and the final boundary follow. */
			phase: "yield";
			answer: EntryId;
	  }
	| {
			/** Waiting on the round's tool tasks, which the generation owns (spec §8.5). */
			phase: "tools";
			/** The tool-calling answer. */
			assistant: EntryId;
			/** Tool tasks created so far, in call order; grows by one per started call of a sequential round. */
			tools: TaskId<ToolTaskResult>[];
			/** Calls of a sequential round not started yet, in call order. */
			pending: string[];
	  };

export type GenerationResult = { entryId: EntryId };

type Runtime = TaskRuntime<GenerationInput, GenerationCheckpoint, GenerationResult, GenerationHooks>;
type Next = NextTaskState<GenerationCheckpoint, GenerationResult>;

/** What classification needs from the request that produced a message. */
type Request = {
	readonly attempt: number;
	readonly compacted: TaskId<CompactionResult> | undefined;
	readonly model: ModelRef;
	readonly cutoff: EntryId;
	/** Committed model context through `cutoff`, when the phase already derived it. */
	readonly messages?: readonly Message[];
	/** Set when the message came from polling, so a still deferred result polls strictly later. */
	readonly pollAt?: number;
};

const DEFAULT_POLL_AFTER_MS = 5000;

/**
 * Built-in generation task: prepares the positional system prompt and tool loadout, requests or polls the model,
 * retries, and classifies the response. The run's inputs live in `pi.live.run`.
 */
export const GenerationTask = defineTask<GenerationInput, GenerationCheckpoint, GenerationResult, GenerationHooks>({
	name: "pi.generation",
	version: 1,
	initial: () => ({ phase: "prepare", attempt: 1 }),
	phases: {
		/**
		 * Render the system prompt and tool loadout and append the positional `pi.system` entries they need, then move to
		 * `request`. The agent and settings resolved here are fixed for this request. Only the Harness writes to a busy
		 * conversation, so the transcript read here is still the tail at the commit.
		 */
		prepare: async (task, runtime, context) => {
			const { conversationId } = runtime;
			const agent = await runtime.agent(context);
			const settings = runtime.settings;
			const { model, thinkingLevel } = agent;
			const resolved = model === undefined ? undefined : runtime.models.getModel(model.provider, model.modelId);
			if (model === undefined || resolved === undefined) return failNoModel(runtime, model, context);
			const { attempt, compacted, overflow } = task.state.checkpoint;
			if (compacted !== undefined && overflow !== undefined) {
				const [outcome] = await runtime.outcomes([compacted], context);
				if (outcome?.status !== "completed" || outcome.result.entryId === undefined) {
					return failModelError(runtime, overflow, context);
				}
			}
			// nek: a next turn's host work before the context is read, then its second steering poll (pi's loop).
			const next = attempt === 1 && compacted === undefined ? task.input.next : undefined;
			if (next !== undefined) await runtime.hooks.each("beforeTurn", (hook) => hook(runtime, context));
			const view = await runtime.context(conversationId, context);
			const shown = replaySections(view.messages);
			const report = (error: unknown) => runtime.report(error);
			let env: ExecutionEnv | undefined;
			try {
				env = await runtime.env(context);
			} catch (error) {
				if (context.abortSignal?.aborted) throw error;
				report(error);
			}
			const input: PromptInput = { conversationId, agent, env, shown: Object.fromEntries(shown), read: runtime };
			const desired = await renderSections(agent.sections, input, shown, report, context);
			const entries = planSystemEntries(view, desired, agent.tools, runtime.now());
			const threshold =
				compacted === undefined
					? thresholdCompaction(view, entries, resolved.contextWindow, settings.compaction)
					: undefined;
			if (threshold === "blocking") {
				// Compact first and prepare again; the transcript is unchanged until the compaction appends.
				await runtime.commit(async (tx): Promise<Next> => {
					const child = await createCompaction(tx, conversationId, { reason: "threshold" }, runtime.taskId);
					const checkpoint = { phase: "prepare", attempt, compacted: child } as const;
					return { status: "waiting", checkpoint, on: [child], policy: "allSettled" };
				}, context);
				return;
			}
			await runtime.commit(async (tx) => {
				// Read before the first write of the commit.
				const boundary = next?.steered === false ? await prepareBoundary(tx, conversationId, settings) : undefined;
				let cutoff = (await tx.scanEntries({ conversationId }, 1)).items[0]?.id;
				for (const entry of entries) cutoff = (await tx.appendEntry(SystemEntry, conversationId, entry)).id;
				// nek: steering queued while the turn prepared joins it, after the prompt changes; a queued reset waits for the
				// next boundary.
				if (
					boundary !== undefined &&
					!boundary.inbox.items.some((item) => item.mode === "write" && item.entry.head === "self")
				) {
					const { users, last } = await applyBoundary(tx, boundary, "postTools", runtime.now());
					const live = await tx.doc(LiveDoc, conversationId);
					if (live.run?.taskId === runtime.taskId) live.run.inputs.push(...users);
					cutoff = last ?? cutoff;
				}
				if (cutoff === undefined) throw new Error(`Conversation ${conversationId} has no entries to send`);
				// Checked in this commit, so a compaction admitted during preparation counts.
				if (threshold === "background" && (await tx.doc(LiveDoc, conversationId)).compactions === undefined) {
					await createCompaction(tx, conversationId, { reason: "threshold" });
				}
				const request = {
					attempt,
					...(compacted === undefined ? {} : { compacted }),
					model,
					thinkingLevel,
					streamOptions: settings.stream,
					cutoff,
				};
				return { status: "running", checkpoint: { phase: "request", ...request } };
			}, context);
		},
		request: async (task, runtime, context) => {
			const { attempt, compacted, model: ref, thinkingLevel, streamOptions, cutoff } = task.state.checkpoint;
			const conversationId = runtime.conversationId;
			await runtime.commit(async (tx) => {
				const live = await tx.doc(LiveDoc, conversationId);
				await convertPartial(tx, live, conversationId);
				live.generation = { attempt };
				return undefined;
			}, context);
			const model = runtime.models.getModel(ref.provider, ref.modelId);
			if (model === undefined) return failNoModel(runtime, ref, context);
			const view = await runtime.context(conversationId, context, cutoff);
			let messages = view.messages;
			await runtime.hooks.each("beforeRequest", async (hook) => {
				const replaced = await hook({ messages }, runtime, context);
				if (replaced !== undefined) messages = replaced.messages;
			});
			const options: SimpleStreamOptions = {
				...streamOptions,
				signal: runtime.signal,
				sessionId: await ensureProviderSessionId(runtime, context),
				...(thinkingLevel === "off" ? {} : { reasoning: thinkingLevel }),
			};
			const message = await streamResponse(runtime, model, messages, options, attempt, context);
			const request = { attempt, compacted, model: ref, cutoff, messages: view.messages };
			await classify(runtime, request, message, context);
		},
		yield: async (task, runtime, context) => {
			const { answer } = task.state.checkpoint;
			const message = (await runtime.entry(AssistantEntry, answer, context))?.model?.[0];
			if (message?.role !== "assistant") throw new Error(`Answer entry ${answer} is not an assistant message`);
			await settleAnswer(runtime, answer, message, context);
		},
		retry: async (task, runtime, context) => {
			const { attempt, compacted, until } = task.state.checkpoint;
			await runtime.sleep(until, context);
			await runtime.commit(async (tx) => {
				(await tx.doc(LiveDoc, runtime.conversationId)).generation = { attempt: attempt + 1 };
				const checkpoint: GenerationCheckpoint = {
					phase: "prepare",
					attempt: attempt + 1,
					...(compacted === undefined ? {} : { compacted }),
				};
				return { status: "running", checkpoint };
			}, context);
		},
		poll: async (task, runtime, context) => {
			const { attempt, compacted, model: ref, cutoff, handle, pollAt } = task.state.checkpoint;
			const model = runtime.models.getModel(ref.provider, ref.modelId);
			if (model === undefined) return failNoModel(runtime, ref, context);
			await runtime.sleep(pollAt, context);
			const message = await runtime.models.fetchDeferred(model, handle, { signal: runtime.signal });
			const request = { attempt, compacted, model: ref, cutoff, pollAt };
			await classify(runtime, request, message, context);
		},
		tools: async (task, runtime, context) => {
			const { assistant, tools, pending } = task.state.checkpoint;
			const [next, ...rest] = pending;
			if (next === undefined) return finishToolRound(runtime, assistant, tools, context);
			// Sequential round: start the next call and wait for it.
			await runtime.commit(async (tx): Promise<Next> => {
				const live = await tx.doc(LiveDoc, runtime.conversationId);
				const taskId = await createToolTask(tx, runtime, assistant, next);
				const slot = live.tools?.find((slot) => slot.callId === next && slot.taskId === undefined);
				if (slot !== undefined) slot.taskId = taskId;
				const checkpoint: GenerationCheckpoint = {
					phase: "tools",
					assistant,
					tools: [...tools, taskId],
					pending: rest,
				};
				return { status: "waiting", checkpoint, on: [taskId], policy: "allSettled" };
			}, context);
		},
	},
	abort: async (task, runtime, context) => {
		const checkpoint = task.state.checkpoint;
		if (checkpoint.phase === "poll") {
			const model = runtime.models.getModel(checkpoint.model.provider, checkpoint.model.modelId);
			if (model !== undefined) {
				try {
					await runtime.models.cancelDeferred(model, checkpoint.handle, { signal: runtime.signal });
				} catch (error) {
					runtime.report(error);
				}
			}
		}
		const conversationId = runtime.conversationId;
		// Runs after the round's tool tasks are terminal; calls never started get `aborted` results (spec §8.5).
		const unstarted =
			checkpoint.phase === "tools"
				? await readCalls(runtime, checkpoint.assistant, checkpoint.pending, context)
				: [];
		// nek: a run aborted before its answer's first content (preparing its first request, or requesting) leaves an
		// empty aborted answer, as pi's loop records one; pi ends a run aborted between turns without one.
		let ref: ModelRef | undefined;
		if (checkpoint.phase === "request") ref = checkpoint.model;
		else if (checkpoint.phase === "prepare" && task.input.next === undefined)
			ref = (await runtime.agent(context)).model;
		const requestModel = ref === undefined ? undefined : runtime.models.getModel(ref.provider, ref.modelId);
		await runtime.commit(async (tx) => {
			const live = await tx.doc(LiveDoc, conversationId);
			const generation = live.generation;
			const contentless =
				generation?.message === undefined && generation?.retry === undefined && generation?.deferred === undefined;
			await convertPartial(tx, live, conversationId);
			if (requestModel !== undefined && contentless) {
				await appendAssistant(tx, conversationId, abortedAnswer(requestModel, runtime.now()));
			}
			for (const call of unstarted) {
				const result = hostToolError(runtime.settings, "aborted", call.name, `Tool ${call.name} was aborted`);
				await appendToolResult(tx, conversationId, call, result, runtime.now());
			}
			endRun(tx, live, runtime.taskId, { status: "unanswered", reason: "aborted" });
			return { status: "terminal", outcome: { status: "aborted" } };
		}, context);
	},
});

/** The calls `callIds` of the assistant entry, in the given order. */
async function readCalls(
	runtime: Runtime,
	assistant: EntryId,
	callIds: readonly string[],
	context: Context,
): Promise<ToolCall[]> {
	const message = (await runtime.entry(AssistantEntry, assistant, context))?.model?.[0];
	const calls = message?.role === "assistant" ? message.content.filter((content) => content.type === "toolCall") : [];
	return callIds.flatMap((id) => calls.filter((call) => call.id === id).slice(0, 1));
}

/** A tool task for call `callId`, owned by the generation. */
function createToolTask(tx: Tx, runtime: Runtime, assistant: EntryId, callId: string): Promise<TaskId<ToolTaskResult>> {
	return tx.createTask(ToolTask, { assistant, callId }, { ownership: { kind: "task", taskId: runtime.taskId } });
}

/**
 * Which threshold compaction preparation starts before its request (spec §8.3): `blocking` above
 * `contextWindow - reserveTokens`, `background` above the background threshold, and only when range selection finds a
 * cut. The caller starts a background one only while no compaction is listed.
 */
function thresholdCompaction(
	view: ContextView,
	planned: readonly { readonly model?: readonly Message[] }[],
	contextWindow: number,
	policy: CompactionPolicy,
): "blocking" | "background" | undefined {
	if (!policy.enabled || contextWindow <= 0) return undefined;
	const tokens = estimateContext(
		view,
		planned.flatMap((entry) => entry.model ?? []),
	);
	const blocking = contextWindow - policy.reserveTokens;
	const background = blocking - policy.backgroundTokens;
	const over =
		tokens > blocking ? "blocking" : policy.backgroundTokens > 0 && tokens > background ? "background" : undefined;
	if (over === undefined || selectCut(view, policy.keepRecentTokens) === undefined) return undefined;
	return over;
}

/** Settle the run's inputs `unanswered` with `model_error` and fail with `text`. */
async function failModelError(runtime: Runtime, text: string, context: Context): Promise<void> {
	await runtime.commit(async (tx) => {
		const live = await tx.doc(LiveDoc, runtime.conversationId);
		endRun(tx, live, runtime.taskId, { status: "unanswered", reason: "model_error", detail: text });
		return {
			status: "terminal",
			outcome: { status: "failed", error: { message: text, detail: { reason: "model_error" } } },
		};
	}, context);
}

/** Settle the run's inputs `unanswered` with `no_model` and fail. */
async function failNoModel(runtime: Runtime, ref: ModelRef | undefined, context: Context): Promise<void> {
	const message =
		ref === undefined ? "No model is configured" : `Model ${ref.provider}/${ref.modelId} is not available`;
	await runtime.commit(async (tx) => {
		const live = await tx.doc(LiveDoc, runtime.conversationId);
		endRun(tx, live, runtime.taskId, { status: "unanswered", reason: "no_model" });
		return { status: "terminal", outcome: { status: "failed", error: { message, detail: { reason: "no_model" } } } };
	}, context);
}

/** nek: the empty answer of a request aborted before its first content, shaped as pi-ai reports an abort. */
function abortedAnswer(model: Model<Api>, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "aborted",
		errorMessage: "Request was aborted",
		timestamp,
	};
}

/**
 * Append a committed partial left by an interrupted, aborted, faulted, or orphaned attempt as an aborted assistant
 * entry; the caller replaces or removes `generation`.
 */
export async function convertPartial(tx: Tx, live: Draft<LiveState>, conversationId: ConversationId): Promise<void> {
	const partial = live.generation?.message;
	if (partial === undefined) return;
	const message = copyJson(partial) as unknown as AssistantMessage;
	await appendAssistant(tx, conversationId, { ...message, stopReason: "aborted" });
}

/**
 * Stream one request and return the terminal message. Partials commit as trailing writes at most every
 * `progress.partialIntervalMs` (default 100 ms) with one commit in flight; `finally` stops the throttle and awaits that
 * commit, so no stale partial lands after the outcome. A commit appends what text and thinking grew by and applies
 * the argument changes since the last one (`PartialChanges`), so its cost follows the new text, not the strings' length.
 */
async function streamResponse(
	runtime: Runtime,
	model: Model<Api>,
	messages: readonly Message[],
	options: SimpleStreamOptions,
	attempt: number,
	context: Context,
): Promise<AssistantMessage> {
	const interval = runtime.settings.progress.partialIntervalMs;
	let pending: AssistantMessage | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let inFlight: Promise<void> | undefined;
	let stopped = false;
	const changes = new PartialChanges();
	const flush = (): void => {
		timer = undefined;
		const partial = pending;
		pending = undefined;
		if (partial === undefined || stopped) return;
		inFlight = (async () => {
			// Copy synchronously: the provider keeps mutating its partial. The changes since the last commit belong to it.
			const message = copyJson(partial, { omitUndefinedProperties: true }) as { content: JsonValue[] };
			const taken = changes.take(message);
			try {
				await runtime.commit(async (tx) => {
					const live = await tx.doc(LiveDoc, runtime.conversationId);
					live.generation ??= { attempt };
					changes.commit(live.generation as Draft<Record<string, JsonValue>>, message, taken);
					return undefined;
				}, context);
			} catch (error) {
				changes.restore(taken);
				throw error;
			}
		})()
			.catch((error: unknown) => {
				// Rejections after an abort mark or close are expected; the committed state stays consistent.
				if (!runtime.signal.aborted) runtime.report(error);
			})
			.finally(() => {
				inFlight = undefined;
				if (pending !== undefined && !stopped) timer = setTimeout(flush, interval);
			});
	};
	try {
		const events = runtime.models.streamSimple(model, { messages: [...messages] }, options);
		for await (const event of events) {
			// A partial without content, such as pi-ai's opening `start` event, shows nothing; a deferred response
			// never gets past it, so it never leaves a partial.
			if (event.type === "done" || event.type === "error" || event.partial.content.length === 0) continue;
			changes.observe(event);
			pending = event.partial;
			if (timer === undefined && inFlight === undefined) timer = setTimeout(flush, interval);
		}
		return await events.result();
	} finally {
		stopped = true;
		clearTimeout(timer);
		await inFlight;
	}
}

/** Classify a terminal provider message in one commit that also clears the partial. */
async function classify(
	runtime: Runtime,
	request: Request,
	response: AssistantMessage,
	context: Context,
): Promise<void> {
	let message = response;
	// An abort mark or close: the abort invocation or the reopened run handles the committed state.
	runtime.signal.throwIfAborted();
	const conversationId = runtime.conversationId;
	const { attempt, compacted, model: ref, cutoff } = request;
	if (message.stopReason === "deferred" && message.deferred !== undefined) {
		const handle = message.deferred;
		const pollAt = Math.max(
			runtime.now() + (handle.pollAfterMs ?? DEFAULT_POLL_AFTER_MS),
			request.pollAt === undefined ? Number.NEGATIVE_INFINITY : request.pollAt + 1,
		);
		await runtime.commit(async (tx) => {
			(await tx.doc(LiveDoc, conversationId)).generation = { attempt, deferred: { pollAt } };
			const checkpoint = {
				phase: "poll",
				attempt,
				...(compacted === undefined ? {} : { compacted }),
				model: ref,
				cutoff,
				handle,
				pollAt,
			} as const;
			return { status: "running", checkpoint };
		}, context);
		return;
	}
	// nek: a replacement is classified and committed instead; a crash before that commit loses both, and the request
	// is sent again.
	await runtime.hooks.each("afterResponse", async (hook) => {
		message = (await hook(message, runtime, context))?.message ?? message;
	});
	const calls = message.content.filter((content): content is ToolCall => content.type === "toolCall");
	if (message.stopReason === "toolUse" && calls.length > 0) {
		return startToolRound(runtime, request, message, calls, context);
	}
	// nek: an answer cut at the output limit may carry truncated tool calls; each fails without running, as in pi, and
	// the run continues so the model can reissue them.
	if (message.stopReason === "length" && calls.length > 0) {
		return startToolRound(runtime, request, message, calls, context, true);
	}
	if (message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse") {
		return answer(runtime, message, context);
	}
	// The retry and compaction policies govern the next attempt, so they are read now rather than pinned at preparation.
	const settings = runtime.settings;
	const overflow = message.stopReason === "error" && isContextOverflow(message);
	if (overflow && compacted === undefined && settings.compaction.enabled) {
		const policy = settings.compaction;
		const view = await runtime.context(conversationId, context, cutoff);
		if (selectCut(view, policy.keepRecentTokens) !== undefined) {
			const text = message.errorMessage ?? "Context overflow";
			await runtime.commit(async (tx): Promise<Next> => {
				const live = await tx.doc(LiveDoc, conversationId);
				await appendAssistant(tx, conversationId, message);
				delete live.generation;
				const child = await createCompaction(tx, conversationId, { reason: "overflow" }, runtime.taskId);
				const checkpoint = { phase: "prepare", attempt, compacted: child, overflow: text } as const;
				return { status: "waiting", checkpoint, on: [child], policy: "allSettled" };
			}, context);
			return;
		}
	}
	const policy = settings.retry;
	// An overflow is never retried: only a compaction can make the next request fit.
	const retry =
		message.stopReason === "error" &&
		!overflow &&
		isRetryableAssistantError(message) &&
		policy.enabled &&
		attempt <= policy.maxRetries;
	const until = retry ? runtime.now() + retryDelayMs(policy, attempt) : 0;
	await runtime.commit(async (tx): Promise<Next> => {
		const live = await tx.doc(LiveDoc, conversationId);
		await appendAssistant(tx, conversationId, message);
		if (retry) {
			live.generation = { attempt, retry: { at: until, error: message.errorMessage ?? "" } };
			const checkpoint = {
				phase: "retry",
				attempt,
				...(compacted === undefined ? {} : { compacted }),
				until,
			} as const;
			return { status: "running", checkpoint };
		}
		const text = message.errorMessage ?? `Model response ended with stop reason ${message.stopReason}`;
		endRun(tx, live, runtime.taskId, { status: "unanswered", reason: "model_error", detail: text });
		return {
			status: "terminal",
			outcome: { status: "failed", error: { message: text, detail: { reason: "model_error" } } },
		};
	}, context);
}

/**
 * A final answer; the final boundary places queued items (spec §6). The first `onYield` continuation appends a user
 * message and hands the run to a successor generation, but only when the boundary selected no user item and no reset.
 * Otherwise the run's inputs settle `done`, and selected user items start the next run. nek: the hooks' entries follow
 * the answer, before the boundary's items; `continue: true` hands over without a user message.
 */
async function answer(runtime: Runtime, message: AssistantMessage, context: Context): Promise<void> {
	let yieldHooks = 0;
	await runtime.hooks.each("onYield", () => {
		yieldHooks++;
	});
	if (yieldHooks === 0) return settleAnswer(runtime, undefined, message, context);
	// nek: with `onYield` hooks the answer commits first, so they see its entry, as pi's turn_end does; the decision and
	// the boundary follow in the `yield` phase, which a crash in between resumes.
	await runtime.commit(async (tx): Promise<Next> => {
		const live = await tx.doc(LiveDoc, runtime.conversationId);
		const entry = await appendAssistant(tx, runtime.conversationId, message);
		delete live.generation;
		return { status: "running", checkpoint: { phase: "yield", answer: entry.id } };
	}, context);
}

/**
 * The final answer's `onYield` decision, then the final boundary or the continuation; the answer is appended in the
 * boundary's commit unless already committed as `committed` (nek).
 */
async function settleAnswer(
	runtime: Runtime,
	committed: EntryId | undefined,
	message: AssistantMessage,
	context: Context,
): Promise<void> {
	// nek: hooks asked so far add their entries until the first continuation, which ends the asking.
	const decision = await pinnedDecision(
		runtime,
		"onYield",
		async (): Promise<YieldDecision | undefined> => {
			let continuation: UserInput | true | undefined;
			const entries: EntryDraft[] = [];
			await runtime.hooks.each("onYield", async (hook) => {
				if (continuation !== undefined) return;
				// `answer()` commits the answer first whenever an onYield hook exists.
				if (committed === undefined) throw new Error("onYield asked before the answer was committed");
				const result = await hook(message, runtime, context, committed);
				continuation = result?.continue;
				entries.push(...(result?.entries ?? []));
			});
			if (continuation === undefined && entries.length === 0) return undefined;
			return { ...(continuation === undefined ? {} : { continue: continuation }), entries };
		},
		context,
	);
	const continuation = decision?.continue;
	const hookEntries = decision?.entries ?? [];
	const conversationId = runtime.conversationId;
	await runtime.commit(async (tx): Promise<Next> => {
		// Queue modes are read on the Session line, when the boundary is decided.
		const boundary = await prepareBoundary(tx, conversationId, runtime.settings);
		const live = await tx.doc(LiveDoc, conversationId);
		const answerId = committed ?? (await appendAssistant(tx, conversationId, message)).id;
		const result: Next = { status: "terminal", outcome: { status: "completed", result: { entryId: answerId } } };
		await appendHookEntries(tx, boundary, hookEntries);
		if (continuation === true) {
			// nek: `continue: true` keeps the run going, polling the queues as pi's loop does: queued steering joins the
			// continuation and follow-ups wait for its answer; without steering, follow-ups join it. The host checked that
			// the context can continue (pi's condition: it ends in a non-assistant message).
			const now = runtime.now();
			let { users, reset } = await applyBoundary(tx, boundary, "postTools", now);
			if (!reset && users.length === 0) ({ users, reset } = await applyBoundary(tx, boundary, "final", now));
			if (!reset) {
				if (live.run?.taskId === runtime.taskId) live.run.inputs.push(...users);
				handOver(live, runtime.taskId, await createGeneration(tx, conversationId, { steered: users.length > 0 }));
				return result;
			}
			endRun(tx, live, runtime.taskId, { status: "done", answer: answerId });
			if (users.length > 0) await startRun(tx, conversationId, live, users);
			return result;
		}
		const { users, reset } = await applyBoundary(tx, boundary, "final", runtime.now());
		if (continuation !== undefined && users.length === 0 && !reset) {
			const user = { role: "user", content: continuation, timestamp: runtime.now() } as const;
			await tx.appendEntry(UserEntry, conversationId, { model: [user] });
			handOver(live, runtime.taskId, await createGeneration(tx, conversationId));
			return result;
		}
		endRun(tx, live, runtime.taskId, { status: "done", answer: answerId });
		if (users.length > 0) await startRun(tx, conversationId, live, users);
		return result;
	}, context);
}

/**
 * Append the tool-calling answer and start its tool round in one commit (spec §8.3). A call to a tool the request did
 * not offer gets its `tool_unavailable` result here; every other call gets a tool task owned by the generation, only the
 * first one now when the round is sequential. The generation then waits for them in its `tools` phase, keeping the run.
 */
async function startToolRound(
	runtime: Runtime,
	request: Request,
	message: AssistantMessage,
	calls: readonly ToolCall[],
	context: Context,
	truncated = false,
): Promise<void> {
	const conversationId = runtime.conversationId;
	const messages = request.messages ?? (await runtime.context(conversationId, context, request.cutoff)).messages;
	const offered = new Set(getCurrentTools(messages).map((tool) => tool.name));
	// Read as the round starts; a tool is resolved as its tool task resolves it.
	const tools = (await runtime.agent(context)).tools;
	const sequential =
		runtime.settings.toolExecution === "sequential" ||
		calls.some(
			(call) =>
				offered.has(call.name) && tools.find((tool) => tool.name === call.name)?.executionMode === "sequential",
		);
	await runtime.commit(async (tx): Promise<Next> => {
		const live = await tx.doc(LiveDoc, conversationId);
		const entry = await appendAssistant(tx, conversationId, message);
		const slots: ToolSlot[] = [];
		const tools: TaskId<ToolTaskResult>[] = [];
		const pending: string[] = [];
		for (const call of calls) {
			if (truncated) {
				const failed = hostToolError(
					runtime.settings,
					"truncated",
					call.name,
					`Tool ${call.name} was not run: the answer hit the output limit, so its arguments may be truncated`,
				);
				const result = await appendToolResult(tx, conversationId, call, failed, runtime.now());
				slots.push({ callId: call.id, name: call.name, status: "done", entry: result.id });
				continue;
			}
			if (!offered.has(call.name)) {
				const unavailable = hostToolError(
					runtime.settings,
					"tool_unavailable",
					call.name,
					`Tool ${call.name} is not available`,
				);
				const result = await appendToolResult(tx, conversationId, call, unavailable, runtime.now());
				slots.push({ callId: call.id, name: call.name, status: "done", entry: result.id });
				continue;
			}
			if (sequential && tools.length > 0) {
				pending.push(call.id);
				slots.push({ callId: call.id, name: call.name, status: "pending" });
				continue;
			}
			const taskId = await createToolTask(tx, runtime, entry.id, call.id);
			tools.push(taskId);
			slots.push({ callId: call.id, name: call.name, taskId, status: "pending" });
		}
		delete live.generation;
		live.tools = slots;
		const checkpoint = { phase: "tools", assistant: entry.id, tools, pending } as const;
		return { status: "waiting", checkpoint, on: tools, policy: "allSettled" };
	}, context);
}

/**
 * The round's tools are terminal: apply their controls and either end the run at the final boundary (`terminate`,
 * `handoff`, or a queued reset) or hand it to the next generation at the `postTools` boundary (spec §8.5).
 */
async function finishToolRound(
	runtime: Runtime,
	assistant: EntryId,
	tools: readonly TaskId<ToolTaskResult>[],
	context: Context,
): Promise<void> {
	const conversationId = runtime.conversationId;
	const controls = new Map<TaskId, ToolControl | undefined>();
	const outcomes = await runtime.outcomes(tools, context);
	tools.forEach((id, index) => {
		const outcome = outcomes[index]!;
		controls.set(id, outcome.status === "completed" ? outcome.result.control : undefined);
	});
	const slots = (await runtime.snapshot(LiveDoc, conversationId, context))?.tools ?? [];
	const results = slots.flatMap((slot) => (slot.entry === undefined ? [] : [slot.entry]));
	const decided = await pinnedDecision(
		runtime,
		"afterTools",
		async (): Promise<{ readonly entries: readonly EntryDraft[] } | undefined> => {
			const entries: EntryDraft[] = [];
			await runtime.hooks.each("afterTools", async (hook) => {
				entries.push(...((await hook(assistant, results, runtime, context))?.entries ?? []));
			});
			return entries.length === 0 ? undefined : { entries };
		},
		context,
	);
	// Every call of the round, including those answered without a task, must ask to terminate.
	const terminate =
		slots.length > 0 &&
		slots.every((slot) => slot.taskId !== undefined && controls.get(slot.taskId)?.terminate === true);
	const added = [...controls.values()].flatMap((control) => control?.addTools ?? []);
	// The last handoff in call order wins.
	const handoff = [...controls.values()].findLast((control) => control?.handoff !== undefined)?.handoff;
	await runtime.commit(async (tx): Promise<Next> => {
		const boundary = await prepareBoundary(tx, conversationId, runtime.settings);
		if (added.length > 0) await addTools(tx, conversationId, added);
		const live = await tx.doc(LiveDoc, conversationId);
		const now = runtime.now();
		await appendHookEntries(tx, boundary, decided?.entries ?? []);
		if (terminate || handoff !== undefined) {
			if (handoff !== undefined) {
				const message = { role: "user", content: handoff, timestamp: now } as const;
				const entry = await tx.appendEntry(ResetEntry, conversationId, { head: "self", model: [message] });
				boundary.head = entry.id;
			}
			const { users } = await applyBoundary(tx, boundary, "final", now);
			endRun(tx, live, runtime.taskId, { status: "done", answer: assistant });
			if (users.length > 0) await startRun(tx, conversationId, live, users);
		} else {
			const { users, reset } = await applyBoundary(tx, boundary, "postTools", now);
			if (reset) {
				// The queued reset cut the run's context before an answer.
				endRun(tx, live, runtime.taskId, { status: "unanswered", reason: "reset" });
				if (users.length > 0) await startRun(tx, conversationId, live, users);
			} else {
				delete live.tools;
				if (live.run?.taskId === runtime.taskId) live.run.inputs.push(...users);
				handOver(live, runtime.taskId, await createGeneration(tx, conversationId, { steered: users.length > 0 }));
			}
		}
		return { status: "terminal", outcome: { status: "completed", result: { entryId: assistant } } };
	}, context);
}

/**
 * Append a provider result and add its usage to `pi.usage` in the same commit.
 * REMINDER: every built-in writer of assistant entries goes through here, so the usage ledger stays complete.
 */
async function appendAssistant(
	tx: Tx,
	conversationId: ConversationId,
	message: AssistantMessage,
): Promise<TypedEntry<never>> {
	await recordUsage(tx, conversationId, "models", `${message.provider}/${message.model}`, message.usage);
	return tx.appendEntry(AssistantEntry, conversationId, { model: [message] });
}

/** Start a run for `inputs`, placed input submissions: a new generation takes `pi.live.run`. */
export async function startRun(
	tx: Tx,
	conversationId: ConversationId,
	live: Draft<LiveState>,
	inputs: SubmissionId[],
): Promise<void> {
	live.run = { taskId: await createGeneration(tx, conversationId), inputs };
}

/** A generation owned by its conversation; nek: `next` marks a run's next turn. */
function createGeneration(
	tx: Tx,
	conversationId: ConversationId,
	next?: GenerationInput["next"],
): Promise<TaskId<GenerationResult>> {
	const input: GenerationInput = next === undefined ? {} : { next };
	return tx.createTask(GenerationTask, input, { ownership: { kind: "conversation" }, conversationId });
}

/** Hand run control from `from` to `to`; the run's inputs move with it. */
export function handOver(live: Draft<LiveState>, from: TaskId, to: TaskId): void {
	if (live.run?.taskId === from) live.run.taskId = to;
}

/**
 * nek: ask hooks for a decision once per task. A decision is pinned in a task memo before the commit that consumes it,
 * so a rerun after a crash in between applies the same decision without asking again. No decision pins nothing, so the
 * hooks are asked again.
 */
async function pinnedDecision<T extends object>(
	runtime: Runtime,
	hook: "onYield" | "afterTools",
	ask: () => Promise<T | undefined>,
	context: Context,
): Promise<T | undefined> {
	const name = `pi.hook.${hook}`;
	const pinned = await runtime.memo<JsonValue>(name, context);
	if (pinned !== undefined) return pinned as unknown as T;
	const decision = await ask();
	if (decision === undefined) return undefined;
	const candidate = copyJson(decision as unknown as JsonValue, { omitUndefinedProperties: true });
	return (await runtime.memo(name, candidate, context)) as unknown as T;
}

/** nek: append hook entries, advancing the boundary's active range for head writes as a placed write does. */
async function appendHookEntries(tx: Tx, boundary: Boundary, entries: readonly EntryDraft[]): Promise<void> {
	for (const draft of entries) {
		const entry = await tx.appendEntry(boundary.conversationId, draft);
		if (draft.head !== undefined) boundary.head = draft.head === "self" ? entry.id : draft.head;
	}
}

/** nek: whether the last of `entries` with model messages ends in a non-assistant message, pi's condition to continue. */
export function endsInInput(entries: readonly EntryDraft[]): boolean {
	const last = entries.findLast((entry) => (entry.model?.length ?? 0) > 0)?.model?.at(-1);
	return last !== undefined && last.role !== "assistant";
}
