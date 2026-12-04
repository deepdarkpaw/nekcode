import { afterEach, describe, expect, test, vi } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import { ProcessLifecycle } from "../../../src/modes/shared/process-lifecycle.ts";

// Regression for https://github.com/earendil-works/pi/issues/5724
//
// `proper-lockfile` installs `signal-exit`, whose signal listener re-sends
// SIGTERM/SIGHUP when it observes no other process listeners during the same
// signal dispatch. InteractiveMode must therefore keep its signal handlers
// registered until async terminal cleanup has completed.

class ProcessExitError extends Error {}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve: (() => void) | undefined;
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return {
		promise,
		resolve: () => resolve?.(),
	};
}

async function callShutdown(lifecycle: ProcessLifecycle, options?: { fromSignal?: boolean }): Promise<void> {
	try {
		await lifecycle.shutdown(options);
	} catch (error) {
		if (!(error instanceof ProcessExitError)) throw error;
	}
}

describe("InteractiveMode SIGTERM shutdown with signal-exit (#5724)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("keeps signal handlers registered while signal-triggered cleanup is pending", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);

		const order: string[] = [];
		const dispose = deferred();
		const lifecycle = new ProcessLifecycle({
			disposeRuntime: vi.fn(() => {
				order.push("dispose");
				return dispose.promise;
			}),
			session: () => ({}) as AgentSession,
			disableThemeSync: vi.fn(),
			drainInput: vi.fn(async () => {
				order.push("drainInput");
			}),
			stop: vi.fn(() => {
				order.push("stop");
			}),
			stopAfterFatalError: vi.fn(),
			restoreTerminalOnCrash: vi.fn(),
			dimResumeLabel: (text) => text,
			showError: vi.fn(),
			addFatalNote: vi.fn(),
		});
		const unregister = vi.spyOn(lifecycle, "unregister").mockImplementation(() => {
			order.push("unregister");
		});

		const shutdownPromise = callShutdown(lifecycle, { fromSignal: true });
		await Promise.resolve();

		expect(order).toEqual(["dispose"]);
		expect(unregister).not.toHaveBeenCalled();

		dispose.resolve();
		await shutdownPromise;

		expect(order).toEqual(["dispose", "drainInput", "stop"]);
	});
});
