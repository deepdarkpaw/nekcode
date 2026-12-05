import { describe, expect, it } from "vitest";
import { createRpcRequestScheduler } from "../src/modes/rpc/request-scheduler.ts";

/** A request that runs until released, recording when it starts. */
function gated(log: string[], name: string) {
	let release = () => {};
	const done = new Promise<void>((resolve) => {
		release = resolve;
	});
	return {
		handle: async () => {
			log.push(name);
			await done;
		},
		release,
	};
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("RPC request scheduler", () => {
	it("runs at most maxRunning requests and starts waiting ones in arrival order", async () => {
		const scheduler = createRpcRequestScheduler(2, 10);
		const started: string[] = [];
		const requests = ["a", "b", "c", "d"].map((name) => gated(started, name));
		for (const request of requests) expect(scheduler.submit(request.handle)).toBe(true);
		await flush();
		expect(started).toEqual(["a", "b"]);

		requests[1].release();
		await flush();
		expect(started).toEqual(["a", "b", "c"]);
		requests[0].release();
		await flush();
		expect(started).toEqual(["a", "b", "c", "d"]);
	});

	it("starts control requests at once, without taking a slot", async () => {
		const scheduler = createRpcRequestScheduler(1, 10);
		const started: string[] = [];
		const busy = gated(started, "busy");
		const queued = gated(started, "queued");
		scheduler.submit(busy.handle);
		scheduler.submit(queued.handle);
		const abort = gated(started, "abort");
		expect(scheduler.submit(abort.handle, true)).toBe(true);
		await flush();
		expect(started).toEqual(["busy", "abort"]);

		// A finished control request frees nothing; the slot is still the busy request's.
		abort.release();
		await flush();
		expect(started).toEqual(["busy", "abort"]);
		busy.release();
		await flush();
		expect(started).toEqual(["busy", "abort", "queued"]);
	});

	it("refuses a request when too many wait, and frees the slot of a failed request", async () => {
		const scheduler = createRpcRequestScheduler(1, 1);
		const started: string[] = [];
		let fail = (_error: Error) => {};
		const failing = new Promise<void>((_resolve, reject) => {
			fail = reject;
		});
		const failed = (async () => {
			started.push("failing");
			await failing;
		})();
		expect(scheduler.submit(() => failed)).toBe(true);
		const waiting = gated(started, "waiting");
		expect(scheduler.submit(waiting.handle)).toBe(true);
		expect(scheduler.submit(gated(started, "refused").handle)).toBe(false);
		// Control requests are never refused.
		expect(scheduler.submit(gated(started, "control").handle, true)).toBe(true);

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			fail(new Error("handler failed"));
			await flush();
			await flush();
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
		expect(started).toEqual(["failing", "control", "waiting"]);
		// The failure still surfaces: the scheduler only frees the slot.
		expect(unhandled).toEqual([expect.objectContaining({ message: "handler failed" })]);
	});
});
