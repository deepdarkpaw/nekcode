import { type AssistantMessage, type FauxResponseStep, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, AgentSessionEvent, AgentSessionEventListener } from "../src/core/agent-session.ts";
import { DEFAULT_NEK_CONFIG } from "../src/extensions/nek/config.ts";
import {
	ACTIVITY_MAX_CHARS,
	clampAwaitTimeout,
	type SubagentConfig,
	SubagentRegistry,
} from "../src/extensions/nek/services/subagent-registry.ts";
import type { SubagentRecord } from "../src/extensions/nek/types.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

interface Gate {
	promise: Promise<void>;
	open: () => void;
}

function createGate(): Gate {
	let open = () => {};
	const promise = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { promise, open };
}

/** Faux reply that waits for the gate (or the request's abort) before answering. */
function gatedReply(gate: Gate, text: string): FauxResponseStep {
	return async (_context, options) => {
		await new Promise<void>((resolve) => {
			void gate.promise.then(resolve);
			if (options?.signal?.aborted) resolve();
			options?.signal?.addEventListener("abort", () => resolve(), { once: true });
		});
		return fauxAssistantMessage(text);
	};
}

function config(overrides: Partial<SubagentConfig>): SubagentConfig {
	return { ...DEFAULT_NEK_CONFIG.subagent, ...overrides };
}

function fakeSession(events: AgentSessionEvent[]): AgentSession {
	let listener: AgentSessionEventListener | undefined;
	return {
		sessionId: "fake-subagent",
		sessionFile: undefined,
		model: undefined,
		messages: [],
		subscribe(next: AgentSessionEventListener) {
			listener = next;
			return () => {
				listener = undefined;
			};
		},
		prompt: async () => {
			for (const event of events) listener?.(event);
		},
		abort: async () => {},
		dispose: () => {},
		getLastAssistantText: () => undefined,
	} as unknown as AgentSession;
}

/**
 * A reopened child whose session resumed a run a crash interrupted: busy until `finish()` or `abort()`. Prompts are
 * recorded and answered at once.
 */
function resumedChild() {
	const messages: AssistantMessage[] = [];
	const prompts: string[] = [];
	let running = true;
	let endRun = () => {};
	const runEnded = new Promise<void>((resolve) => {
		endRun = () => {
			running = false;
			resolve();
		};
	});
	const session = {
		sessionId: "reopened-child",
		sessionFile: undefined,
		model: undefined,
		messages,
		get isStreaming() {
			return running;
		},
		subscribe: () => () => {},
		waitForIdle: () => runEnded,
		abort: vi.fn(async () => {
			if (!running) return;
			messages.push(fauxAssistantMessage("", { stopReason: "aborted" }));
			endRun();
		}),
		prompt: vi.fn(async (text: string) => {
			if (running) throw new Error("Agent is already processing.");
			prompts.push(text);
			messages.push(fauxAssistantMessage(`answer to ${text}`));
		}),
		dispose: () => {},
		getLastAssistantText: () => {
			const last = messages.at(-1);
			return last?.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
		},
	};
	const finish = () => {
		messages.push(fauxAssistantMessage("resumed run done"));
		endRun();
	};
	return { session, prompts, finish };
}

function reopenInput(session: AgentSession, overrides: { interrupt?: boolean; signal?: AbortSignal } = {}) {
	return {
		id: "reopened-child",
		prompt: "continue",
		interrupt: overrides.interrupt ?? false,
		background: false,
		signal: overrides.signal,
		reopen: { description: "reopened", type: "explorer", createSession: async () => session },
	};
}

describe("SubagentRegistry reopen of a child with a resumed run", () => {
	it("returns at once and sends the prompt after the resumed run ends", async () => {
		const child = resumedChild();
		const registry = new SubagentRegistry(config({}), () => {});
		const record = await registry.resume(reopenInput(child.session as unknown as AgentSession));

		expect(record).toMatchObject({ id: "reopened-child", status: "running" });
		expect(child.prompts).toEqual([]);
		child.finish();
		expect(await registry.wait(record.id)).toMatchObject({ status: "completed", finalText: "answer to continue" });
		expect(child.prompts).toEqual(["continue"]);
	});

	it("moves a foreground wait to the background when the user sends a message", async () => {
		const child = resumedChild();
		const registry = new SubagentRegistry(config({}), () => {});
		const record = await registry.resume(reopenInput(child.session as unknown as AgentSession));

		const waiting = registry.wait(record.id);
		registry.interruptWaits();
		await expect(waiting).resolves.toMatchObject({ status: "running", background: true });
		child.finish();
		await vi.waitFor(() => expect(registry.get(record.id)?.status).toBe("completed"));
		expect(child.prompts).toEqual(["continue"]);
	});

	it("cancels the queued prompt when the parent aborts during the resumed run", async () => {
		const child = resumedChild();
		const registry = new SubagentRegistry(config({}), () => {});
		const controller = new AbortController();
		const record = await registry.resume(
			reopenInput(child.session as unknown as AgentSession, { signal: controller.signal }),
		);

		controller.abort();
		expect(await registry.wait(record.id)).toMatchObject({ status: "aborted" });
		expect(child.session.abort).toHaveBeenCalled();
		expect(child.prompts).toEqual([]);
	});

	it("replaces the resumed run with interrupt", async () => {
		const child = resumedChild();
		const registry = new SubagentRegistry(config({}), () => {});
		const record = await registry.resume(reopenInput(child.session as unknown as AgentSession, { interrupt: true }));

		expect(child.session.abort).toHaveBeenCalledTimes(1);
		expect(await registry.wait(record.id)).toMatchObject({ status: "completed", finalText: "answer to continue" });
		expect(child.prompts).toEqual(["continue"]);
	});
});

describe("SubagentRegistry", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	/** A faux-backed child session factory whose replies are queued up front. */
	async function child(responses: FauxResponseStep[]): Promise<Harness> {
		const harness = await createHarness();
		harness.setResponses(responses);
		harnesses.push(harness);
		return harness;
	}

	function startInput(harness: Harness, description: string, background = true) {
		return {
			description,
			type: "generalPurpose",
			prompt: `do ${description}`,
			background,
			createSession: async () => harness.session,
		};
	}

	it("collapses multiline tool arguments and assistant activity to bounded single lines", async () => {
		const assistantText = `${"prefix\n".repeat(20)}final assistant line\twith tabs`;
		const events = [
			{
				type: "tool_execution_start",
				toolCallId: "call-1",
				toolName: "bash",
				args: { command: "first line\n\tsecond line\rthird line" },
			} as unknown as AgentSessionEvent,
			{
				type: "message_update",
				message: fauxAssistantMessage(assistantText),
				assistantMessageEvent: {},
			} as unknown as AgentSessionEvent,
		];
		const activities: string[] = [];
		const registry = new SubagentRegistry(
			config({}),
			() => {},
			(record) => {
				if (record.activity) activities.push(record.activity);
			},
		);

		const record = await registry.start({
			description: "activity test",
			type: "generalPurpose",
			prompt: "run activity test",
			background: false,
			createSession: async () => fakeSession(events),
		});
		await registry.wait(record.id);

		// pi#nek-subagent-card-newlines
		expect(activities.length).toBeGreaterThanOrEqual(2);
		expect(activities[0]).toContain("first line second line third line");
		expect(activities[1]).toContain("final assistant line with tabs");
		for (const activity of activities) {
			expect(activity).not.toMatch(/[\n\r\t]/);
			expect(activity.length).toBeLessThanOrEqual(ACTIVITY_MAX_CHARS);
		}
	});

	it("folds text deltas into the activity line and reports foreground progress at most once per window", async () => {
		const chunks = Array.from({ length: 200 }, (_, index) => `word${index}${index % 7 === 0 ? "\n\t" : " "}`);
		const message = fauxAssistantMessage("");
		const events: AgentSessionEvent[] = [
			{ type: "message_start", message } as unknown as AgentSessionEvent,
			{ type: "message_update", message, assistantMessageEvent: { type: "start" } } as unknown as AgentSessionEvent,
			{
				type: "message_update",
				message,
				assistantMessageEvent: { type: "thinking_delta", delta: "hmm" },
			} as unknown as AgentSessionEvent,
			...chunks.map(
				(delta) =>
					({
						type: "message_update",
						message,
						assistantMessageEvent: { type: "text_delta", delta },
					}) as unknown as AgentSessionEvent,
			),
		];
		const changes: boolean[] = [];
		const registry = new SubagentRegistry(
			config({}),
			() => {},
			(_record, activity) => changes.push(activity),
		);
		// The child streams once the foreground caller listens.
		const gate = createGate();
		const session = fakeSession(events);
		const prompt = session.prompt.bind(session);
		session.prompt = async (...args) => {
			await gate.promise;
			return prompt(...args);
		};
		const record = await registry.start({
			description: "stream",
			type: "generalPurpose",
			prompt: "stream",
			background: false,
			createSession: async () => session,
		});
		const progress: string[] = [];
		const waiting = registry.wait(record.id, (current) => progress.push(current.activity ?? ""));
		gate.open();
		const done = await waiting;

		const expected = chunks.join("").replace(/\s+/g, " ").trim().slice(-ACTIVITY_MAX_CHARS);
		expect(done.activity).toBe(expected);
		// 200 deltas, one synchronous burst: the first report, then the final state when the run settles.
		expect(progress.length).toBeLessThanOrEqual(2);
		expect(progress.at(-1)).toBe(expected);
		// The start without text and the thinking delta changed nothing; each text delta is an activity-only change.
		expect(changes.filter((activity) => activity)).toHaveLength(200);
	});

	it("sums input and cache writes, excludes cache reads, and stamps activity changes", async () => {
		const usageMessage = (input: number, output: number, cacheRead: number, cacheWrite: number) => {
			const message = fauxAssistantMessage("partial");
			message.usage = { ...message.usage, input, output, cacheRead, cacheWrite };
			return { type: "message_end", message } as unknown as AgentSessionEvent;
		};
		const events = [
			{ type: "tool_execution_start", toolCallId: "c", toolName: "read", args: {} } as unknown as AgentSessionEvent,
			usageMessage(100, 20, 1_000, 50),
			usageMessage(10, 5, 2_000, 0),
		];
		const snapshots: Array<Pick<SubagentRecord, "usage" | "lastActivityAt" | "activity">> = [];
		const registry = new SubagentRegistry(
			config({}),
			() => {},
			(record) =>
				snapshots.push({ usage: record.usage, lastActivityAt: record.lastActivityAt, activity: record.activity }),
		);
		const before = Date.now();
		const record = await registry.start({
			description: "usage test",
			type: "generalPurpose",
			prompt: "run usage test",
			background: false,
			createSession: async () => fakeSession(events),
		});
		await registry.wait(record.id);

		expect(registry.get(record.id)?.usage).toEqual({ input: 160, output: 25 });
		const first = snapshots.find((snapshot) => snapshot.activity?.startsWith("read"));
		expect(first?.lastActivityAt).toBeGreaterThanOrEqual(before);
		// Usage is replaced, not mutated, so earlier snapshots keep their totals.
		expect(snapshots.map((snapshot) => snapshot.usage)).toContainEqual({ input: 150, output: 20 });
	});

	it("counts failed-request usage once across resume without mutating snapshots", async () => {
		const gate = createGate();
		const harness = await child([
			fauxAssistantMessage("partial answer", { stopReason: "error", errorMessage: "invalid_api_key" }),
			gatedReply(gate, "recovered"),
		]);
		const registry = new SubagentRegistry(config({}), () => {});
		const record = await registry.start(startInput(harness, "usage recovery", false));
		const failedSnapshot = { ...(await registry.wait(record.id)) };
		const failedMessages = harness
			.eventsOfType("message_end")
			.flatMap((event) => (event.message.role === "assistant" ? [event.message] : []));
		expect(failedMessages).toHaveLength(1);
		const failedUsage = failedMessages[0].usage;
		const failedTotals = { input: failedUsage.input + failedUsage.cacheWrite, output: failedUsage.output };
		expect(failedTotals.input).toBeGreaterThan(0);
		expect(failedTotals.output).toBeGreaterThan(0);
		expect(failedUsage.cacheWrite).toBeGreaterThan(0);
		expect(failedSnapshot).toMatchObject({ status: "errored", error: "invalid_api_key", usage: failedTotals });

		await registry.resume({ id: record.id, prompt: "recover", interrupt: false, background: false });
		// Starting another run neither clears the failed request's usage nor counts it again.
		expect(record.usage).toBe(failedSnapshot.usage);
		expect(record.usage).toEqual(failedTotals);
		gate.open();
		const completed = await registry.wait(record.id);

		const messages = harness
			.eventsOfType("message_end")
			.flatMap((event) => (event.message.role === "assistant" ? [event.message] : []));
		expect(messages).toHaveLength(2);
		expect(harness.faux.state.callCount).toBe(2);
		const resumedUsage = messages[1].usage;
		expect(resumedUsage.cacheRead).toBeGreaterThan(0);
		expect(completed).toMatchObject({
			status: "completed",
			finalText: "recovered",
			usage: {
				input: failedTotals.input + resumedUsage.input + resumedUsage.cacheWrite,
				output: failedTotals.output + resumedUsage.output,
			},
		});
		expect(completed.usage).not.toBe(failedSnapshot.usage);
		expect(failedSnapshot).toMatchObject({ status: "errored", error: "invalid_api_key", usage: failedTotals });
	});

	it("clamps await timeouts to [1000, awaitMaxMs] and treats <= 0 as non-blocking", () => {
		const limits = config({ awaitDefaultMs: 30_000, awaitMaxMs: 60_000 });
		expect(clampAwaitTimeout(undefined, limits)).toBe(30_000);
		expect(clampAwaitTimeout(0, limits)).toBe(0);
		expect(clampAwaitTimeout(-5, limits)).toBe(0);
		expect(clampAwaitTimeout(10, limits)).toBe(1000);
		expect(clampAwaitTimeout(5_000, limits)).toBe(5_000);
		expect(clampAwaitTimeout(9_000_000, limits)).toBe(60_000);
	});

	it("rejects starts beyond maxConcurrent, including parallel starts", async () => {
		const gate = createGate();
		const registry = new SubagentRegistry(config({ maxConcurrent: 2 }), () => {});
		const children = await Promise.all([1, 2, 3].map(() => child([gatedReply(gate, "ok")])));

		const results = await Promise.allSettled(
			children.map((harness, index) => registry.start(startInput(harness, `t${index}`))),
		);

		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
		const rejected = results.find((result) => result.status === "rejected");
		expect(String(rejected?.status === "rejected" ? rejected.reason : "")).toContain(
			"Subagent limit reached (2 running). Wait for one to finish or cancel one with /subagents.",
		);
		gate.open();
		// On the durable engine each child settles after its own commits, so the two finish one after the other.
		await vi.waitFor(() => expect(registry.runningCount()).toBe(0), { timeout: 5_000 });
	});

	it("evicts the earliest finished observed record beyond maxRetained and disposes its session", async () => {
		const registry = new SubagentRegistry(config({ maxRetained: 2 }), () => {});
		const first = await child([fauxAssistantMessage("one")]);
		const disposeFirst = vi.spyOn(first.session, "dispose");
		const a = await registry.start(startInput(first, "a", false));
		await registry.wait(a.id);
		const b = await registry.start(startInput(await child([fauxAssistantMessage("two")]), "b", false));
		await registry.wait(b.id);

		const c = await registry.start(startInput(await child([fauxAssistantMessage("three")]), "c", false));
		await registry.wait(c.id);

		expect(registry.list().map((record) => record.description)).toEqual(["b", "c"]);
		expect(registry.get(a.id)).toBeUndefined();
		expect(disposeFirst).toHaveBeenCalled();
	});

	it("never evicts running or unobserved records", async () => {
		const gate = createGate();
		const registry = new SubagentRegistry(config({ maxRetained: 1 }), () => {});
		await registry.start(startInput(await child([gatedReply(gate, "a")]), "a"));
		await registry.start(startInput(await child([gatedReply(gate, "b")]), "b"));
		expect(registry.list()).toHaveLength(2);
		gate.open();
		await vi.waitFor(() => expect(registry.runningCount()).toBe(0));
		expect(registry.list()).toHaveLength(2);
	});

	/** Start background children that finish on their own, and wait until they did (without observing them). */
	async function finishedChildren(registry: SubagentRegistry, count: number): Promise<SubagentRecord[]> {
		const records: SubagentRecord[] = [];
		for (let index = 0; index < count; index++) {
			records.push(
				await registry.start(startInput(await child([fauxAssistantMessage(`done ${index}`)]), `c${index}`)),
			);
		}
		await vi.waitFor(() => expect(records.every((record) => record.status === "completed")).toBe(true));
		return records;
	}

	it("parallel resumes of finished children cannot exceed maxConcurrent", async () => {
		const registry = new SubagentRegistry(config({ maxConcurrent: 1 }), () => {});
		const [first, second] = await finishedChildren(registry, 2);
		registry.drainUnobserved();
		const gate = createGate();
		const resume = (id: string) =>
			registry.resume({ id, prompt: "again", interrupt: false, background: true, beforeLaunch: () => gate.promise });
		const results = Promise.allSettled([resume(first!.id), resume(second!.id)]);
		gate.open();
		const [a, b] = await results;
		expect([a!.status, b!.status].sort()).toEqual(["fulfilled", "rejected"]);
		const rejected = [a, b].find((result): result is PromiseRejectedResult => result?.status === "rejected");
		expect(String(rejected?.reason)).toMatch(/Subagent limit reached/);
		expect(registry.runningCount()).toBeLessThanOrEqual(1);
	});

	it("refuses a second resume of the same child while the first prepares", async () => {
		const registry = new SubagentRegistry(config({}), () => {});
		const [record] = await finishedChildren(registry, 1);
		registry.drainUnobserved();
		const gate = createGate();
		const first = registry.resume({
			id: record!.id,
			prompt: "again",
			interrupt: false,
			background: true,
			beforeLaunch: () => gate.promise,
		});
		await expect(
			registry.resume({ id: record!.id, prompt: "twice", interrupt: false, background: true }),
		).rejects.toThrow(/already being resumed/);
		gate.open();
		await first;
	});

	it("evicts observed records over maxRetained as soon as they are read", async () => {
		const registry = new SubagentRegistry(config({ maxRetained: 1 }), () => {});
		const gate = createGate();
		const records = [
			await registry.start(startInput(await child([gatedReply(gate, "one")]), "one")),
			await registry.start(startInput(await child([gatedReply(gate, "two")]), "two")),
		];
		gate.open();
		await vi.waitFor(() => expect(records.every((record) => record.status === "completed")).toBe(true));
		expect(registry.list()).toHaveLength(2);
		expect((await registry.await(undefined, 0)).done).toHaveLength(2);
		expect(registry.list()).toHaveLength(1);
	});

	it("holds new children back while unread results fill the retention budget", async () => {
		const registry = new SubagentRegistry(config({ maxRetained: 2 }), () => {});
		await finishedChildren(registry, 2);
		await expect(registry.start(startInput(await child([fauxAssistantMessage("more")]), "more"))).rejects.toThrow(
			/Subagent results waiting \(2 finished/,
		);
		registry.drainUnobserved();
		const record = await registry.start(startInput(await child([fauxAssistantMessage("more")]), "more"));
		expect(record.status).toBe("running");
		await registry.wait(record.id);
		expect(registry.list().length).toBeLessThanOrEqual(2);
	});

	it("keeps the start of a final answer that is one line over the size limit", async () => {
		const registry = new SubagentRegistry(config({ finalTextMaxBytes: 1024 }), () => {});
		const answer = JSON.stringify({ rows: Array.from({ length: 400 }, (_, index) => index) });
		const record = await registry.start(startInput(await child([fauxAssistantMessage(answer)]), "long"));
		const done = await registry.wait(record.id);
		expect(done?.status).toBe("completed");
		expect(done?.finalText?.startsWith('{"rows":[0,1,2,')).toBe(true);
		expect(Buffer.byteLength(done?.finalText ?? "", "utf8")).toBeLessThanOrEqual(1024);
	});

	it("await returns the first subagent that finishes and marks it observed", async () => {
		const slow = createGate();
		const fast = createGate();
		const registry = new SubagentRegistry(config({}), () => {});
		await registry.start(startInput(await child([gatedReply(slow, "slow result")]), "slow"));
		const fastRecord = await registry.start(startInput(await child([gatedReply(fast, "fast result")]), "fast"));

		const waiting = registry.await(undefined, 10_000);
		fast.open();
		const { done, timedOut } = await waiting;

		expect(timedOut).toBe(false);
		expect(done.map((record) => record.id)).toEqual([fastRecord.id]);
		expect(done[0]).toMatchObject({ status: "completed", finalText: "fast result", observed: true });
		slow.open();
	});

	it("await with a non-positive timeout is a non-blocking status check", async () => {
		const gate = createGate();
		const registry = new SubagentRegistry(config({}), () => {});
		await registry.start(startInput(await child([gatedReply(gate, "later")]), "pending"));
		const startedAt = Date.now();
		expect(await registry.await(undefined, 0)).toEqual({ done: [], timedOut: false });
		expect(await registry.await(undefined, -1)).toEqual({ done: [], timedOut: false });
		expect(Date.now() - startedAt).toBeLessThan(500);
		gate.open();
	});

	it("await clamps tiny timeouts up to one second and reports timed_out", async () => {
		const gate = createGate();
		const registry = new SubagentRegistry(config({}), () => {});
		await registry.start(startInput(await child([gatedReply(gate, "later")]), "pending"));
		const startedAt = Date.now();

		const result = await registry.await(undefined, 1);

		expect(result).toEqual({ done: [], timedOut: true });
		expect(Date.now() - startedAt).toBeGreaterThanOrEqual(950);
		gate.open();
	});

	it("resume of a running subagent fails without interrupt and replaces the run with interrupt", async () => {
		const gate = createGate();
		const harness = await child([gatedReply(gate, "first"), fauxAssistantMessage("second answer")]);
		const registry = new SubagentRegistry(config({}), () => {});
		const record = await registry.start(startInput(harness, "job", false));
		// (a) The durable engine sends no request for a run aborted while preparing it, so the gated reply would be left
		// for the replacement run; replace the run once its request is out, as the old loop's immediate request was.
		await vi.waitFor(() => expect(harness.faux.state.callCount).toBe(1));

		await expect(
			registry.resume({ id: record.id, prompt: "again", interrupt: false, background: false }),
		).rejects.toThrow(`Subagent ${record.id} is still running. Pass interrupt: true to replace its current run.`);

		await registry.resume({ id: record.id, prompt: "change course", interrupt: true, background: false });
		const done = await registry.wait(record.id);

		expect(done).toMatchObject({ status: "completed", finalText: "second answer" });
		const userTexts = harness.session.messages.filter((message) => message.role === "user");
		expect(userTexts).toHaveLength(2);
	});

	it("notifies once for an unobserved background finish, and drainUnobserved is idempotent", async () => {
		const notified: SubagentRecord[] = [];
		const registry = new SubagentRegistry(config({}), (record) => notified.push(record));
		const record = await registry.start(startInput(await child([fauxAssistantMessage("bg done")]), "bg"));
		await vi.waitFor(() => expect(notified).toHaveLength(1));

		expect(registry.drainUnobserved().map((drained) => drained.id)).toEqual([record.id]);
		expect(registry.drainUnobserved()).toEqual([]);
		expect(await registry.await(undefined, 0)).toEqual({ done: [], timedOut: false });
	});

	it("does not notify for a background subagent observed by await before it finishes", async () => {
		const gate = createGate();
		const notified: SubagentRecord[] = [];
		const registry = new SubagentRegistry(config({}), (record) => notified.push(record));
		await registry.start(startInput(await child([gatedReply(gate, "done")]), "bg"));

		const waiting = registry.await(undefined, 10_000);
		gate.open();
		expect((await waiting).done).toHaveLength(1);

		expect(notified).toEqual([]);
		expect(registry.drainUnobserved()).toEqual([]);
	});

	it("interrupts an await without stopping the background subagent", async () => {
		const gate = createGate();
		const registry = new SubagentRegistry(config({}), () => {});
		const record = await registry.start(startInput(await child([gatedReply(gate, "later")]), "pending"));

		const waiting = registry.await(undefined, 10_000);
		registry.interruptWaits();
		await expect(waiting).resolves.toMatchObject({ done: [], timedOut: false, interrupted: true });
		expect(registry.get(record.id)).toMatchObject({ status: "running", background: true });
		gate.open();
		await vi.waitFor(() => expect(registry.get(record.id)?.status).toBe("completed"));
	});

	it("detaches a foreground wait when interrupted", async () => {
		const gate = createGate();
		const registry = new SubagentRegistry(config({}), () => {});
		const record = await registry.start(startInput(await child([gatedReply(gate, "later")]), "foreground", false));

		const waiting = registry.wait(record.id);
		registry.interruptWaits();
		await expect(waiting).resolves.toMatchObject({ id: record.id, status: "running", background: true });
		gate.open();
		await vi.waitFor(() => expect(registry.get(record.id)?.status).toBe("completed"));
	});

	it.each([
		{ failure: new DOMException("cancelled before generation", "AbortError"), status: "aborted" },
		{ failure: new Error("provider failed before cancellation"), status: "errored" },
	])("classifies preflight failures without masking real errors: $status", async ({ failure, status }) => {
		let rejectPrompt!: (error: Error) => void;
		const pending = new Promise<void>((_resolve, reject) => {
			rejectPrompt = reject;
		});
		const session = fakeSession([]);
		session.prompt = () => pending;
		session.abort = async () => {
			rejectPrompt(failure);
		};
		const notified: SubagentRecord[] = [];
		const registry = new SubagentRegistry(config({}), (record) => notified.push(record));
		const record = await registry.start({
			description: "preflight cancellation",
			type: "explorer",
			prompt: "not submitted",
			background: true,
			createSession: async () => session,
		});
		await registry.abort(record.id);
		expect(registry.get(record.id)?.status).toBe(status);
		expect(registry.get(record.id)?.error).toBe(status === "errored" ? failure.message : undefined);
		expect(notified).toEqual([]);
	});

	it("abort cancels a running subagent without a notice", async () => {
		const gate = createGate();
		const notified: SubagentRecord[] = [];
		const registry = new SubagentRegistry(config({}), (record) => notified.push(record));
		const record = await registry.start(startInput(await child([gatedReply(gate, "never")]), "cancel me"));

		await registry.abort(record.id);

		expect(registry.get(record.id)?.status).toBe("aborted");
		expect(notified).toEqual([]);
	});
});

describe("SubagentRegistry layers: live children, unread results, and closed records", () => {
	/** Child sessions with a session file that answer each prompt at once; `closing` holds disposals back. */
	function savedChildren() {
		const sessions: Array<{ prompts: string[]; disposed: boolean }> = [];
		let closing: Promise<void> | undefined;
		const create = async (): Promise<AgentSession> => {
			const messages: AssistantMessage[] = [];
			const state = { prompts: [] as string[], disposed: false };
			sessions.push(state);
			return {
				sessionId: "saved-child",
				sessionFile: "saved-child.sqlite",
				model: undefined,
				messages,
				isStreaming: false,
				subscribe: () => () => {},
				prompt: async (text: string) => {
					state.prompts.push(text);
					messages.push(fauxAssistantMessage(`answer to ${text}`));
				},
				abort: async () => {},
				dispose: async () => {
					await closing;
					state.disposed = true;
				},
				getLastAssistantText: () =>
					messages
						.at(-1)
						?.content.flatMap((block) => (block.type === "text" ? [block.text] : []))
						.join(""),
			} as unknown as AgentSession;
		};
		const reopened: SubagentRecord[] = [];
		const closed = {
			reopenSession: async (record: SubagentRecord) => {
				reopened.push({ ...record });
				return create();
			},
			readTranscript: (sessionFile: string) => [{ role: "user", content: `read from ${sessionFile}` }],
		};
		return {
			sessions,
			reopened,
			closed,
			create,
			holdClosing: (until: Promise<void>) => {
				closing = until;
			},
		};
	}

	const startSaved = (create: () => Promise<AgentSession>, background: boolean) => ({
		description: "saved",
		type: "explorer",
		prompt: "first",
		background,
		createSession: create,
	});

	it("closes a child once its result is read, keeps the record, and reopens it to resume", async () => {
		const children = savedChildren();
		const registry = new SubagentRegistry(config({}), () => {}, undefined, children.closed);
		const record = await registry.start(startSaved(children.create, false));
		expect(await registry.wait(record.id)).toMatchObject({ status: "completed", finalText: "answer to first" });
		await vi.waitFor(() => expect(children.sessions[0]?.disposed).toBe(true));
		expect(registry.get(record.id)).toMatchObject({
			status: "completed",
			observed: true,
			finalText: "answer to first",
		});
		expect(registry.transcript(record.id)).toEqual([{ role: "user", content: "read from saved-child.sqlite" }]);

		await registry.resume({ id: record.id, prompt: "second", interrupt: false, background: false });
		expect(children.reopened).toMatchObject([{ id: record.id, sessionFile: "saved-child.sqlite" }]);
		expect(await registry.wait(record.id)).toMatchObject({ status: "completed", finalText: "answer to second" });
		expect(children.sessions[1]?.prompts).toEqual(["second"]);
		await vi.waitFor(() => expect(children.sessions[1]?.disposed).toBe(true));
	});

	it("closes a reattached child once read and reopens it with the registry's factory", async () => {
		const children = savedChildren();
		const registry = new SubagentRegistry(config({}), () => {}, undefined, children.closed);
		const record = await registry.reattach({
			description: "reattached",
			type: "explorer",
			prompt: "first",
			background: false,
			createSession: children.create,
		});
		expect(await registry.wait(record.id)).toMatchObject({ finalText: "answer to first" });
		await vi.waitFor(() => expect(children.sessions[0]?.disposed).toBe(true));

		await registry.resume({ id: record.id, prompt: "second", interrupt: false, background: false });
		expect(children.reopened).toHaveLength(1);
		expect(await registry.wait(record.id)).toMatchObject({ finalText: "answer to second" });
	});

	it("keeps unread results and children without a session file open", async () => {
		const children = savedChildren();
		const registry = new SubagentRegistry(config({}), () => {}, undefined, children.closed);
		const background = await registry.start(startSaved(children.create, true));
		await vi.waitFor(() => expect(registry.get(background.id)?.status).toBe("completed"));
		// An unread result waits as a notice with its session.
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(children.sessions[0]?.disposed).toBe(false);
		expect(registry.drainUnobserved().map((done) => done.id)).toEqual([background.id]);
		await vi.waitFor(() => expect(children.sessions[0]?.disposed).toBe(true));

		const memory = fakeSession([]);
		const disposed = vi.fn();
		memory.dispose = disposed;
		const kept = new SubagentRegistry(config({}), () => {}, undefined, children.closed);
		const record = await kept.start({ ...startSaved(async () => memory, false), description: "in memory" });
		await kept.wait(record.id);
		expect(disposed).not.toHaveBeenCalled();
		expect(kept.transcript(record.id)).toEqual([]);
	});

	it("reopens only after the closing session released its file", async () => {
		const children = savedChildren();
		let release = () => {};
		children.holdClosing(
			new Promise<void>((resolve) => {
				release = resolve;
			}),
		);
		const registry = new SubagentRegistry(config({}), () => {}, undefined, children.closed);
		const record = await registry.start(startSaved(children.create, false));
		await registry.wait(record.id);

		const resumed = registry.resume({ id: record.id, prompt: "second", interrupt: false, background: false });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(children.reopened).toEqual([]);
		release();
		await resumed;
		expect(children.reopened).toHaveLength(1);
		expect(children.sessions[0]?.disposed).toBe(true);
	});

	it("aborting a closed child does nothing, and shutdown waits for closing sessions", async () => {
		const children = savedChildren();
		let release = () => {};
		children.holdClosing(
			new Promise<void>((resolve) => {
				release = resolve;
			}),
		);
		const registry = new SubagentRegistry(config({}), () => {}, undefined, children.closed);
		const record = await registry.start(startSaved(children.create, false));
		await registry.wait(record.id);
		await registry.abort(record.id);
		expect(registry.get(record.id)?.status).toBe("completed");

		let shutDown = false;
		const shutdown = registry.disposeAll().then(() => {
			shutDown = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(shutDown).toBe(false);
		release();
		await shutdown;
		expect(children.sessions[0]?.disposed).toBe(true);
		expect(registry.list()).toEqual([]);
	});
});
