import { afterEach, describe, expect, test, vi } from "vitest";
import {
	crashReportInstructions,
	formatCrashExtensionHint,
	isDeadTerminalError,
	registerProcessLifecycleHandlers,
} from "../src/modes/shared/lifecycle.ts";

describe("shared process lifecycle", () => {
	afterEach(() => vi.restoreAllMocks());

	test("classifies dead-terminal write errors", () => {
		expect(isDeadTerminalError(Object.assign(new Error("x"), { code: "EIO" }))).toBe(true);
		expect(isDeadTerminalError(Object.assign(new Error("x"), { code: "EPIPE" }))).toBe(true);
		expect(isDeadTerminalError(Object.assign(new Error("x"), { code: "ENOENT" }))).toBe(false);
		expect(isDeadTerminalError("EIO")).toBe(false);
	});

	test("formats crash hints and instructions", () => {
		expect(formatCrashExtensionHint(["a.ts", "b.ts"])).toContain("extensions `a.ts` and `b.ts`");
		expect(crashReportInstructions("/s.jsonl")).toBe("A crash occurred: run `nek -r` to resume the session.");
		expect(crashReportInstructions(undefined)).toBe("A crash occurred: restart nek.");
	});

	test("registers prepended signal and uncaught handlers and removes them on cleanup", () => {
		const before = {
			sigterm: process.listenerCount("SIGTERM"),
			uncaught: process.listenerCount("uncaughtException"),
			stdoutError: process.stdout.listenerCount("error"),
		};
		const onSignal = vi.fn();
		const onUncaughtException = vi.fn();
		const cleanup = registerProcessLifecycleHandlers({ onSignal, onDeadTerminal: vi.fn(), onUncaughtException });
		expect(process.listenerCount("SIGTERM")).toBe(before.sigterm + 1);
		expect(process.listenerCount("uncaughtException")).toBe(before.uncaught + 1);
		expect(process.stdout.listenerCount("error")).toBe(before.stdoutError + 1);
		(process.listeners("SIGTERM")[0] as () => void)();
		expect(onSignal).toHaveBeenCalledOnce();
		const error = new Error("boom");
		(process.listeners("uncaughtException")[0] as (error: Error) => void)(error);
		expect(onUncaughtException).toHaveBeenCalledWith(error);
		cleanup();
		expect(process.listenerCount("SIGTERM")).toBe(before.sigterm);
		expect(process.listenerCount("uncaughtException")).toBe(before.uncaught);
		expect(process.stdout.listenerCount("error")).toBe(before.stdoutError);
	});
});
