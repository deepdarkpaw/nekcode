import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession, AgentSessionEvent } from "../../../core/agent-session.ts";
import { formatSize } from "../../../core/tools/truncate.ts";
import type { NekConfig } from "../config.ts";
import type { SubagentRecord, SubagentStatus } from "../types.ts";
import { modelRef } from "./child-session.ts";

/** Registry limits and timeouts (NekConfig.subagent). */
export type SubagentConfig = NekConfig["subagent"];

/** Arguments of `start()`: the record fields and a factory for the child session. */
export interface StartSubagentInput {
	description: string;
	/** Agent type name, stored on the record. */
	type: string;
	prompt: string;
	background: boolean;
	/** Parent abort signal of a foreground subagent; background subagents survive the parent's Esc. */
	signal?: AbortSignal;
	createSession: () => Promise<AgentSession>;
	/** Runs once the child exists and before its prompt is sent, e.g. to remember its session for a crash rerun. */
	beforeLaunch?: (record: SubagentRecord) => Promise<void>;
}

/**
 * Arguments of `reattach()`: a child that a crashed run of the same tool call started. Its reopened session resumes
 * an interrupted run by itself; `prompt` is sent only when it never reached the child.
 */
export interface ReattachSubagentInput {
	description: string;
	type: string;
	prompt: string;
	background: boolean;
	signal?: AbortSignal;
	createSession: () => Promise<AgentSession>;
}

/** Arguments of `resume()`. `reopen` restores a child that is no longer retained (e.g. after a restart). */
export interface ResumeSubagentInput {
	id: string;
	prompt: string;
	interrupt: boolean;
	background: boolean;
	signal?: AbortSignal;
	reopen?: { description: string; type: string; createSession: () => Promise<AgentSession> };
	/** Adjust the child before the run starts, e.g. restrict its active tools in plan mode. */
	prepare?: (session: AgentSession) => void;
	/** Runs before the prompt is sent, e.g. to remember the child for a crash rerun. */
	beforeLaunch?: (record: SubagentRecord) => Promise<void>;
}

/** Result of `await()`: the finished records it returned (now observed) and whether the wait timed out. */
export interface AwaitSubagentsResult {
	done: SubagentRecord[];
	timedOut: boolean;
	interrupted?: boolean;
}

/** Opens the saved session of a child whose session the registry closed, to resume it. */
export type ReopenSubagentSession = (record: SubagentRecord) => Promise<AgentSession>;

/**
 * Elements of Map<id, SubagentEntry>. A running or unread child holds its session; a finished, read child with a
 * session file keeps only its record (`session` undefined) until a resume reopens it.
 */
interface SubagentEntry {
	record: SubagentRecord;
	session: AgentSession | undefined;
	/** The disposal of a closed session; a reopen waits for it to release the session file. */
	closed?: Promise<void>;
	done: Promise<void>;
	unsubscribe: () => void;
	/** Progress listener of the foreground subagent call waiting on this entry. */
	onProgress?: (record: SubagentRecord) => void;
	/** Abort requested for the current run; re-applied on `agent_start` when it arrived before the run was active. */
	abortRequested: boolean;
	/** Removes the parent abort listener when a foreground wait is detached. */
	detachAbort?: () => void;
	/** When the current run was launched (`Date.now()`), so a parent abort can stop what its run started. */
	launchedAt: number;
	/**
	 * End of the streamed assistant text, whitespace collapsed, at most `ACTIVITY_TAIL_CHARS`: text deltas extend it,
	 * so the activity line never rescans the whole answer.
	 */
	textTail: string;
	/** Foreground progress waiting for the end of its 100 ms window. */
	progressTimer?: ReturnType<typeof setTimeout>;
	/** When foreground progress was last reported (`Date.now()`). */
	progressAt: number;
}

/** Maximum characters retained for the latest streamed activity text. */
export const ACTIVITY_MAX_CHARS = 80;

/** Collapsed streamed text kept to derive the activity line: twice the line, so collapsing never shortens it. */
const ACTIVITY_TAIL_CHARS = 2 * ACTIVITY_MAX_CHARS;

/** Minimum time between two progress reports of one child to a foreground caller. */
export const PROGRESS_INTERVAL_MS = 100;

/** Collapse streamed content into one bounded activity line. */
function compactActivity(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(-ACTIVITY_MAX_CHARS);
}

/** Lower bound of a blocking await (Codex clamp). */
export const MIN_AWAIT_MS = 1000;

/**
 * Timeout of one await (plan.md section 7.6): omitted -> `awaitDefaultMs`; `<= 0` -> 0 (non-blocking status check);
 * otherwise clamped to `[1000, awaitMaxMs]`.
 */
export function clampAwaitTimeout(requested: number | undefined, config: SubagentConfig): number {
	const value = requested ?? config.awaitDefaultMs;
	if (value <= 0) return 0;
	return Math.min(Math.max(value, MIN_AWAIT_MS), Math.max(config.awaitMaxMs, MIN_AWAIT_MS));
}

/**
 * In-memory registry of subagent runs (plan.md section 7.6), the only class of the extension. It owns the child
 * sessions, their run promises, and the "settled" broadcast that `await` listens to. Running subagents are bounded by
 * `maxConcurrent`; retained records by `maxRetained`: finished, observed records are evicted oldest first as soon as
 * there are too many, and finished records nobody has seen yet hold new starts back once they alone fill it.
 *
 * Three layers: running children and finished ones the parent has not read yet keep their sessions (the latter wait
 * as completion notices); a finished child the parent has read keeps only its small record, its session closed, when
 * it has a session file and the registry can reopen it (`reopenSession`); a resume reopens it. Children without a
 * session file stay whole: nothing could reopen them.
 */
export class SubagentRegistry {
	private readonly config: SubagentConfig;
	private readonly notify: (record: SubagentRecord) => void;
	private readonly onChange: (record: SubagentRecord, activity: boolean) => void;
	private readonly entries = new Map<string, SubagentEntry>();
	private readonly settled = new EventTarget();
	private readonly waitInterrupted = new EventTarget();
	/** Starts that passed the limit check but have no running record yet; parallel calls must not overshoot. */
	private pendingStarts = 0;
	/** Children a resume is preparing; a second resume of the same child must not run it twice. */
	private readonly resuming = new Set<string>();
	/** Child sessions being disposed after eviction or once read; shutdown waits for them. */
	private readonly closing = new Set<Promise<void>>();
	private readonly reopenSession: ReopenSubagentSession | undefined;
	private readonly readTranscript: ((sessionFile: string) => unknown[]) | undefined;

	/**
	 * `notify` receives a background record that finished unobserved; `onChange` receives every progress and status
	 * change (UI refresh), with `activity` set when only the activity line changed. With `reopenSession` (and
	 * `readTranscript` for the GUI), finished children the parent has read are closed down to their records.
	 */
	constructor(
		config: SubagentConfig,
		notify: (record: SubagentRecord) => void,
		onChange?: (record: SubagentRecord, activity: boolean) => void,
		closed?: { reopenSession: ReopenSubagentSession; readTranscript: (sessionFile: string) => unknown[] },
	) {
		this.config = config;
		this.notify = notify;
		this.onChange = onChange ?? (() => {});
		this.reopenSession = closed?.reopenSession;
		this.readTranscript = closed?.readTranscript;
	}

	/** Number of records that are still running. */
	runningCount(): number {
		return this.list().filter((record) => record.status === "running").length;
	}

	/** Throw the Codex AgentLimitReached error when another run would exceed `maxConcurrent`. */
	private assertCapacity(): void {
		if (this.runningCount() + this.pendingStarts < this.config.maxConcurrent) return;
		throw new Error(
			`Subagent limit reached (${this.config.maxConcurrent} running). Wait for one to finish or cancel one with /subagents.`,
		);
	}

	/**
	 * Throw when finished records nobody has seen yet fill the retention budget: they cannot be evicted without losing
	 * their results, so new children wait until the parent collects them.
	 */
	private assertRetention(): void {
		const unseen = this.list().filter((record) => record.status !== "running" && !record.observed).length;
		if (unseen < Math.max(1, this.config.maxRetained)) return;
		throw new Error(
			`Subagent results waiting (${unseen} finished, not yet read). Collect them with await before starting more.`,
		);
	}

	/**
	 * Create and adopt a child session while holding a running slot. The slot is released right after `adopt` made
	 * the record running, with no await in between, so parallel calls cannot overshoot `maxConcurrent`.
	 */
	private async adoptWithSlot(
		createSession: () => Promise<AgentSession>,
		description: string,
		type: string,
		background: boolean,
	): Promise<SubagentEntry> {
		this.assertCapacity();
		this.assertRetention();
		this.pendingStarts++;
		try {
			return this.adopt(await createSession(), description, type, background);
		} finally {
			this.pendingStarts--;
		}
	}

	/** Create a child session and run its first prompt without waiting; returns the running record. */
	async start(input: StartSubagentInput): Promise<SubagentRecord> {
		const entry = await this.adoptWithSlot(input.createSession, input.description, input.type, input.background);
		try {
			await input.beforeLaunch?.(entry.record);
		} catch (error) {
			await this.dispose(entry.record.id);
			throw error;
		}
		this.launch(entry, input.prompt, input.signal);
		return entry.record;
	}

	/**
	 * Reopen the child a crashed run of the same tool call started and follow it: its session resumes an interrupted
	 * run by itself, and `prompt` is sent only when the child never received it. Returns the running record.
	 */
	async reattach(input: ReattachSubagentInput): Promise<SubagentRecord> {
		const entry = await this.adoptWithSlot(input.createSession, input.description, input.type, input.background);
		const prompt = lastUserText(entry.session!) === input.prompt ? undefined : input.prompt;
		this.launchAfterResumed(entry, prompt, input.signal);
		return entry.record;
	}

	/**
	 * Send a follow-up prompt to a finished child, or to a running one when `interrupt` is set (Cursor resume). A
	 * reopened child may resume a run a crash interrupted: the prompt follows that run, or replaces it with `interrupt`.
	 */
	async resume(input: ResumeSubagentInput): Promise<SubagentRecord> {
		if (this.resuming.has(input.id)) throw new Error(`Subagent ${input.id} is already being resumed.`);
		this.resuming.add(input.id);
		try {
			const entry = this.entries.get(input.id) ?? (await this.reopen(input));
			if (entry.session === undefined) await this.reopenClosed(entry);
			const session = entry.session!;
			if (entry.record.status === "running") {
				if (!input.interrupt) {
					throw new Error(
						`Subagent ${input.id} is still running. Pass interrupt: true to replace its current run.`,
					);
				}
				entry.record.observed = true;
				await requestAbort(entry);
				await entry.done;
			}
			// Hold the slot across the awaits below until the run begins.
			this.assertCapacity();
			this.pendingStarts++;
			try {
				if (input.interrupt && session.isStreaming) await session.abort();
				entry.record.background = input.background;
				entry.record.model ??= sessionModelRef(session);
				await input.beforeLaunch?.(entry.record);
			} finally {
				this.pendingStarts--;
			}
			this.launchAfterResumed(entry, input.prompt, input.signal, input.prepare);
			return entry.record;
		} finally {
			this.resuming.delete(input.id);
		}
	}

	/** Reopen the session of a retained child the registry closed; waits until its closing released the file. */
	private async reopenClosed(entry: SubagentEntry): Promise<void> {
		if (!this.reopenSession) throw new Error(`Subagent ${entry.record.id} cannot be reopened.`);
		this.assertCapacity();
		this.pendingStarts++;
		try {
			await entry.closed;
			const session = await this.reopenSession(entry.record);
			entry.session = session;
			entry.closed = undefined;
			entry.unsubscribe = session.subscribe((event) => this.trackProgress(entry, event));
		} finally {
			this.pendingStarts--;
		}
	}

	/** Adopt a child that is no longer retained; its session resumes a run a crash interrupted by itself. */
	private async reopen(input: ResumeSubagentInput): Promise<SubagentEntry> {
		if (!input.reopen) throw new Error(`Unknown subagent ${input.id}.`);
		const { createSession, description, type } = input.reopen;
		const entry = await this.adoptWithSlot(createSession, description, type, input.background);
		entry.record.status = "completed";
		entry.record.observed = true;
		return entry;
	}

	/** Wait for one subagent's current run and return its record, marked observed (foreground subagent result). */
	async wait(id: string, onProgress?: (record: SubagentRecord) => void): Promise<SubagentRecord> {
		const entry = this.entries.get(id);
		if (!entry) throw new Error(`Unknown subagent ${id}.`);
		entry.onProgress = onProgress;
		let detached = false;
		let removeInterruptListener = () => {};
		const interrupted = new Promise<void>((resolve) => {
			const listener = () => {
				detached = entry.record.background && entry.record.status === "running";
				resolve();
			};
			removeInterruptListener = () => this.waitInterrupted.removeEventListener("interrupted", listener);
			this.waitInterrupted.addEventListener("interrupted", listener, { once: true });
		});
		try {
			await Promise.race([entry.done, interrupted]);
		} finally {
			removeInterruptListener();
			entry.onProgress = undefined;
		}
		if (detached) return entry.record;
		entry.record.observed = true;
		this.evictIfNeeded();
		return entry.record;
	}

	/**
	 * Wait until one of `ids` (default: every background subagent) finishes or the clamped timeout elapses. Returns the
	 * finished records and marks them observed. Explicit ids return finished records even when already observed.
	 */
	async await(
		ids: string[] | undefined,
		timeoutMs: number | undefined,
		signal?: AbortSignal,
	): Promise<AwaitSubagentsResult> {
		const explicit = ids !== undefined && ids.length > 0;
		const targets = this.targets(ids);
		const finished = takeFinished(targets, explicit);
		if (finished.length > 0) {
			this.evictIfNeeded();
			return { done: finished, timedOut: false };
		}
		const timeout = clampAwaitTimeout(timeoutMs, this.config);
		if (timeout === 0 || !targets.some((record) => record.status === "running")) {
			return { done: [], timedOut: false };
		}
		const result = await this.waitForSettle(() => takeFinished(targets, explicit), timeout, signal);
		this.evictIfNeeded();
		return {
			done: result.done,
			timedOut: result.done.length === 0 && !result.interrupted && !signal?.aborted,
			...(result.interrupted ? { interrupted: true } : {}),
		};
	}

	/**
	 * Take the finished background records that were never delivered to the model and mark them observed; idempotent.
	 * Foreground records are delivered by their own subagent call.
	 */
	drainUnobserved(): SubagentRecord[] {
		const drained = this.list().filter(
			(record) => record.background && record.status !== "running" && !record.observed,
		);
		for (const record of drained) record.observed = true;
		this.evictIfNeeded();
		return drained;
	}

	/** All retained records, oldest first. */
	list(): SubagentRecord[] {
		return [...this.entries.values()].map((entry) => entry.record);
	}

	/** One retained record. */
	get(id: string): SubagentRecord | undefined {
		return this.entries.get(id)?.record;
	}

	/**
	 * Current child transcript for the GUI; the registry remains the single owner of child sessions. A closed child's
	 * transcript is read from its session file without opening the session.
	 */
	transcript(id: string): unknown[] {
		const entry = this.entries.get(id);
		if (!entry) throw new Error(`Unknown subagent ${id}.`);
		if (entry.session) return entry.session.messages.map((message) => structuredClone(message));
		return this.readTranscript!(entry.record.sessionFile!);
	}

	/** End active waits after a user message without aborting the child sessions. */
	interruptWaits(): void {
		for (const entry of this.entries.values()) {
			if (entry.record.status === "running" && !entry.record.background) this.detachEntry(entry);
		}
		this.waitInterrupted.dispatchEvent(new Event("interrupted"));
	}

	/** Cancel a running child; its record stays (status aborted, observed so no notice is sent). */
	async abort(id: string): Promise<void> {
		const entry = this.entries.get(id);
		if (!entry || entry.record.status !== "running") return;
		entry.record.observed = true;
		await requestAbort(entry);
		await entry.done;
	}

	/**
	 * Cancel every running subagent whose current run was launched at or after `since` (the parent run's start), in
	 * the background or not; the parent's abort stops what that run started.
	 */
	async abortLaunchedSince(since: number): Promise<void> {
		const ids = [...this.entries.values()]
			.filter((entry) => entry.record.status === "running" && entry.launchedAt >= since)
			.map((entry) => entry.record.id);
		await Promise.all(ids.map((id) => this.abort(id)));
	}

	/** Abort and dispose every child session, and wait for evicted ones still closing; called on session shutdown. */
	async disposeAll(): Promise<void> {
		for (const id of [...this.entries.keys()]) {
			await this.abort(id);
			await this.dispose(id);
		}
		await Promise.allSettled([...this.closing]);
	}

	private adopt(session: AgentSession, description: string, type: string, background: boolean): SubagentEntry {
		const record = createRecord(session, description, type, background);
		const entry: SubagentEntry = {
			record,
			session,
			done: Promise.resolve(),
			unsubscribe: () => {},
			abortRequested: false,
			launchedAt: Date.now(),
			textTail: "",
			progressAt: 0,
		};
		entry.unsubscribe = session.subscribe((event) => this.trackProgress(entry, event));
		this.entries.set(record.id, entry);
		this.evictIfNeeded();
		return entry;
	}

	private launch(entry: SubagentEntry, prompt: string, signal: AbortSignal | undefined): void {
		const session = entry.session!;
		this.begin(entry, signal, () => session.prompt(prompt, { expandPromptTemplates: false }));
	}

	/**
	 * One tracked run: the run a reopened child resumed by itself, if any, then `prompt`, if given. Tracking the resumed
	 * run makes it abortable and detachable like any other, instead of blocking the caller until it ends.
	 */
	private launchAfterResumed(
		entry: SubagentEntry,
		prompt: string | undefined,
		signal: AbortSignal | undefined,
		prepare?: (session: AgentSession) => void,
	): void {
		const session = entry.session!;
		const resumed = session.isStreaming;
		this.begin(entry, signal, async () => {
			if (resumed) await session.waitForIdle();
			// An abort of the resumed run cancels the prompt queued behind it; that run's aborted answer is the outcome.
			if (prompt === undefined || (resumed && entry.abortRequested)) return;
			prepare?.(session);
			await session.prompt(prompt, { expandPromptTemplates: false });
		});
	}

	private begin(entry: SubagentEntry, signal: AbortSignal | undefined, work: () => Promise<void>): void {
		const record = entry.record;
		record.status = "running";
		record.observed = false;
		record.error = undefined;
		record.endedAt = undefined;
		setActivity(record, undefined);
		entry.abortRequested = false;
		entry.launchedAt = Date.now();
		entry.textTail = "";
		this.onChange(record, false);
		entry.done = this.run(entry, signal, work);
	}

	/** Run one piece of child work (a prompt, or a resumed run) and derive the outcome from its last assistant message. */
	private async run(entry: SubagentEntry, signal: AbortSignal | undefined, work: () => Promise<void>): Promise<void> {
		const onAbort = () => void requestAbort(entry);
		if (signal?.aborted) onAbort();
		else if (signal) {
			signal.addEventListener("abort", onAbort, { once: true });
			entry.detachAbort = () => signal.removeEventListener("abort", onAbort);
		}
		try {
			await work();
			finishRecord(entry.record, entry.session!, this.config.finalTextMaxBytes);
		} catch (error) {
			if (entry.abortRequested && error instanceof Error && error.name === "AbortError") {
				entry.record.status = "aborted";
				entry.record.finalText = undefined;
			} else {
				entry.record.status = "errored";
				entry.record.error = error instanceof Error ? error.message : String(error);
			}
		} finally {
			entry.detachAbort?.();
			delete entry.detachAbort;
			entry.record.endedAt = Date.now();
			this.flushProgress(entry);
			this.onChange(entry.record, false);
			this.settled.dispatchEvent(new Event("settled"));
			if (entry.record.background && !entry.record.observed) this.notify(entry.record);
			this.evictIfNeeded();
		}
	}

	/**
	 * Resolve with the first non-empty `take()` after a settle, or with [] on timeout or abort. `take()` runs inside the
	 * settle broadcast, so the records are observed before the registry decides whether to send a notice.
	 */
	private waitForSettle(
		take: () => SubagentRecord[],
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<{ done: SubagentRecord[]; interrupted: boolean }> {
		if (signal?.aborted) return Promise.resolve({ done: [], interrupted: false });
		return new Promise((resolve) => {
			const finish = (done: SubagentRecord[], interrupted: boolean) => {
				clearTimeout(timer);
				this.settled.removeEventListener("settled", listener);
				this.waitInterrupted.removeEventListener("interrupted", onInterrupted);
				signal?.removeEventListener("abort", onAbort);
				resolve({ done, interrupted });
			};
			const listener = () => {
				const done = take();
				if (done.length > 0) finish(done, false);
			};
			const onAbort = () => finish([], false);
			const onInterrupted = () => finish([], true);
			const timer = setTimeout(() => finish([], false), timeoutMs);
			this.settled.addEventListener("settled", listener);
			this.waitInterrupted.addEventListener("interrupted", onInterrupted, { once: true });
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	/** Explicit ids must exist; without ids every background record is a target (foreground calls wait themselves). */
	private targets(ids: string[] | undefined): SubagentRecord[] {
		if (!ids || ids.length === 0) return this.list().filter((record) => record.background);
		return ids.map((id) => {
			const record = this.get(id);
			if (!record) throw new Error(`Unknown subagent ${id}.`);
			return record;
		});
	}

	/** Keep the latest tool call or assistant text, and the input/output token totals. */
	private trackProgress(entry: SubagentEntry, event: AgentSessionEvent): void {
		const record = entry.record;
		if (event.type === "agent_start" && entry.abortRequested) void entry.session?.abort();
		if (event.type === "tool_execution_start") {
			setActivity(record, compactActivity(`${event.toolName} ${summarizeArgs(event.args)}`));
		} else if (event.type === "message_start" && event.message.role === "assistant") {
			entry.textTail = "";
			return;
		} else if (event.type === "message_update" && event.message.role === "assistant") {
			const activity = this.nextActivity(entry, event.message, event.assistantMessageEvent);
			if (!activity) return;
			setActivity(record, activity);
		} else if (event.type === "message_end" && event.message.role === "assistant") {
			const usage = event.message.usage;
			const previous = record.usage ?? { input: 0, output: 0 };
			// Replace rather than mutate: tool details and notices hold shallow snapshots of the record.
			record.usage = {
				input: previous.input + usage.input + usage.cacheWrite,
				output: previous.output + usage.output,
			};
			this.flushProgress(entry);
			this.onChange(record, false);
			return;
		} else {
			return;
		}
		this.reportProgress(entry);
		this.onChange(record, true);
	}

	/**
	 * The activity line after a streamed assistant update: text deltas extend the collapsed tail; thinking and tool-call
	 * updates change nothing; any other update (start, a text block boundary, a replaced message) rebuilds the tail from
	 * the message.
	 */
	private nextActivity(entry: SubagentEntry, message: AssistantMessage, event: unknown): string | undefined {
		const update = event as { type?: string; delta?: unknown } | undefined;
		const type = update?.type ?? "";
		if (type === "text_delta" && typeof update?.delta === "string") {
			entry.textTail = `${entry.textTail}${update.delta}`.replace(/\s+/g, " ").slice(-ACTIVITY_TAIL_CHARS);
		} else if (type.startsWith("thinking_") || type.startsWith("toolcall_")) {
			return undefined;
		} else {
			entry.textTail = assistantText(message).replace(/\s+/g, " ").slice(-ACTIVITY_TAIL_CHARS);
		}
		return entry.textTail.trim().slice(-ACTIVITY_MAX_CHARS) || undefined;
	}

	/** Report progress to a foreground caller at most every `PROGRESS_INTERVAL_MS`; the latest state always arrives. */
	private reportProgress(entry: SubagentEntry): void {
		if (!entry.onProgress || entry.progressTimer) return;
		const wait = entry.progressAt + PROGRESS_INTERVAL_MS - Date.now();
		if (wait <= 0) {
			this.flushProgress(entry);
			return;
		}
		entry.progressTimer = setTimeout(() => this.flushProgress(entry), wait);
	}

	private flushProgress(entry: SubagentEntry): void {
		if (entry.progressTimer) {
			clearTimeout(entry.progressTimer);
			entry.progressTimer = undefined;
		}
		entry.progressAt = Date.now();
		entry.onProgress?.(entry.record);
	}

	/**
	 * Close the sessions of finished children the parent has read, keeping their records, then evict the
	 * earliest-finished observed records until the registry fits `maxRetained`. Sessions close in the background;
	 * shutdown waits for them. A record a resume is preparing stays.
	 */
	private evictIfNeeded(): void {
		this.closeRead();
		if (this.entries.size <= this.config.maxRetained) return;
		const victims = this.list().filter(
			(record) => record.status !== "running" && record.observed && !this.resuming.has(record.id),
		);
		victims.sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
		for (const victim of victims) {
			if (this.entries.size <= this.config.maxRetained) return;
			const closing = this.dispose(victim.id);
			this.closing.add(closing);
			void closing.finally(() => this.closing.delete(closing)).catch(() => {});
		}
	}

	/**
	 * Close the session of each finished child the parent has read that its session file can reopen; a foreground wait
	 * in progress (`onProgress`) and a resume being prepared keep theirs.
	 */
	private closeRead(): void {
		if (!this.reopenSession) return;
		for (const entry of this.entries.values()) {
			const { record, session } = entry;
			if (session === undefined || record.status === "running" || !record.observed) continue;
			if (record.sessionFile === undefined || entry.onProgress || this.resuming.has(record.id)) continue;
			this.closeSession(entry, session);
		}
	}

	/**
	 * Close a child's session in the background and keep its record. Nothing the entry keeps may close over the session
	 * (a closure created next to one that does shares its scope), or the closed session would stay in memory.
	 */
	private closeSession(entry: SubagentEntry, session: AgentSession): void {
		entry.unsubscribe();
		entry.unsubscribe = noop;
		clearTimeout(entry.progressTimer);
		entry.progressTimer = undefined;
		entry.session = undefined;
		const closing = session.dispose();
		entry.closed = closing.catch(noop);
		this.closing.add(closing);
		void closing.finally(() => this.closing.delete(closing)).catch(noop);
	}

	/** Detach a foreground child without stopping its run. */
	private detachEntry(entry: SubagentEntry): void {
		if (entry.record.status !== "running" || entry.record.background) return;
		entry.record.background = true;
		entry.record.observed = false;
		entry.detachAbort?.();
		delete entry.detachAbort;
		this.onChange(entry.record, false);
	}

	/** Forget a child and close its session; the promise settles once the session is closed. */
	private async dispose(id: string): Promise<void> {
		const entry = this.entries.get(id);
		if (!entry) return;
		entry.unsubscribe();
		clearTimeout(entry.progressTimer);
		this.entries.delete(id);
		if (entry.session) await entry.session.dispose();
		else await entry.closed;
	}
}

function noop(): void {}

/** Abort the child, including preflight; the flag also covers requests before a run exists. */
async function requestAbort(entry: SubagentEntry): Promise<void> {
	entry.abortRequested = true;
	await entry.session?.abort();
}

function createRecord(session: AgentSession, description: string, type: string, background: boolean): SubagentRecord {
	return {
		id: session.sessionId,
		description,
		type,
		background,
		status: "running",
		sessionFile: session.sessionFile,
		startedAt: Date.now(),
		observed: false,
		model: sessionModelRef(session),
		usage: { input: 0, output: 0 },
	};
}

/** Set the activity text and stamp it; every new tool call or streamed text counts as fresh activity. */
function setActivity(record: SubagentRecord, activity: string | undefined): void {
	record.activity = activity;
	record.lastActivityAt = activity === undefined ? undefined : Date.now();
}

function sessionModelRef(session: AgentSession): string | undefined {
	return session.model ? modelRef(session.model) : undefined;
}

/**
 * `text` within `maxBytes` UTF-8 bytes. Longer text keeps its start, cut at a character boundary, so a single long
 * line (JSON, a paragraph without breaks) still shows its beginning; a note with the full size follows and counts
 * toward the limit. Without room for the note, only the start is kept.
 */
export function truncateSubagentText(text: string, maxBytes: number): string {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= maxBytes) return text;
	const note = `\n\n[Truncated to ${formatSize(maxBytes)}; the full text is ${formatSize(bytes.length)}]`;
	const noteBytes = Buffer.byteLength(note, "utf8");
	const budget = noteBytes < maxBytes ? maxBytes - noteBytes : Math.max(0, maxBytes);
	// Continuation bytes (10xxxxxx) do not start a character.
	let end = budget;
	while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
	const head = bytes.subarray(0, end).toString("utf8");
	return budget === maxBytes ? head : `${head}${note}`;
}

/** Derive the final status from the last assistant message (plan.md section 7.6 step 2). */
function finishRecord(record: SubagentRecord, session: AgentSession, maxBytes: number): void {
	const last = lastAssistant(session);
	const text = session.getLastAssistantText();
	record.finalText = text ? truncateSubagentText(text, maxBytes) : undefined;
	record.status = last ? statusFromStopReason(last) : "completed";
	if (record.status === "errored") {
		record.error = truncateSubagentText(last?.errorMessage ?? "The subagent run failed.", maxBytes);
	}
}

function statusFromStopReason(message: AssistantMessage): SubagentStatus {
	if (message.stopReason === "aborted") return "aborted";
	if (message.stopReason === "error") return "errored";
	return "completed";
}

/** Text of the child's last user message. */
function lastUserText(session: AgentSession): string | undefined {
	for (let index = session.messages.length - 1; index >= 0; index--) {
		const message = session.messages[index];
		if (message.role !== "user") continue;
		if (typeof message.content === "string") return message.content;
		return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
	}
	return undefined;
}

function lastAssistant(session: AgentSession): AssistantMessage | undefined {
	for (let index = session.messages.length - 1; index >= 0; index--) {
		const message = session.messages[index];
		if (message.role === "assistant") return message;
	}
	return undefined;
}

/** Finished targets to return; implicit waits skip records that were already observed. Marks them observed. */
function takeFinished(targets: SubagentRecord[], includeObserved: boolean): SubagentRecord[] {
	const finished = targets.filter((record) => record.status !== "running" && (includeObserved || !record.observed));
	for (const record of finished) record.observed = true;
	return finished;
}

function assistantText(message: AssistantMessage): string {
	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("")
		.trim();
}

function summarizeArgs(args: unknown): string {
	if (typeof args !== "object" || args === null) return "";
	const first = Object.values(args).find((value) => typeof value === "string");
	return typeof first === "string" ? first.replace(/\s+/g, " ").slice(0, 60) : "";
}
