import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { EditorKeys } from "../src/modes/shared/editor-keys.ts";
import { EscapeHandlerStack } from "../src/modes/shared/escape-stack.ts";

/** Keys over a fake idle session and editor; every host call is recorded. */
function keys(options: { text?: string; bash?: boolean; action?: "tree" | "fork" | "none"; restored?: number } = {}) {
	const calls: unknown[][] = [];
	let text = options.text ?? "";
	const editor = {
		getText: () => text,
		setText: (value: string) => {
			text = value;
			calls.push(["setText", value]);
		},
	};
	const session = {
		isStreaming: false,
		isBashRunning: false,
		settingsManager: { getDoubleEscapeAction: () => options.action ?? "tree" },
	} as unknown as AgentSession;
	const host = {
		escapeStack: new EscapeHandlerStack(),
		session: () => session,
		editor: () => editor as never,
		isBashMode: () => options.bash ?? false,
		leaveBashMode: () => calls.push(["leaveBashMode"]),
		restoreQueuedMessagesToEditor: () => options.restored ?? 0,
		openTree: () => calls.push(["openTree"]),
		openFork: () => calls.push(["openFork"]),
		shutdown: () => calls.push(["shutdown"]),
		showStatus: (message: string) => calls.push(["status", message]),
		requestRender: () => {},
	};
	return { keys: new EditorKeys(host), calls };
}

afterEach(() => vi.useRealTimers());

describe("EditorKeys", () => {
	it("double Escape on an empty editor runs the configured action; slow presses do not", () => {
		vi.useFakeTimers();
		const tree = keys();
		tree.keys.escape();
		tree.keys.escape();
		expect(tree.calls).toEqual([["openTree"]]);

		const fork = keys({ action: "fork" });
		fork.keys.escape();
		vi.advanceTimersByTime(600);
		fork.keys.escape();
		expect(fork.calls).toEqual([]);
		fork.keys.escape();
		expect(fork.calls).toEqual([["openFork"]]);
	});

	it("Escape in bash mode clears the editor and leaves bash mode", () => {
		const { keys: k, calls } = keys({ text: "!ls", bash: true });
		k.escape();
		expect(calls).toEqual([["setText", ""], ["leaveBashMode"]]);
	});

	it("the clear key clears the editor; a quick second press shuts down", () => {
		const { keys: k, calls } = keys({ text: "draft" });
		k.clear();
		k.clear();
		expect(calls).toEqual([["setText", ""], ["shutdown"]]);
	});

	it("dequeue reports how many queued messages came back", () => {
		const none = keys();
		none.keys.dequeue();
		const two = keys({ restored: 2 });
		two.keys.dequeue();
		expect([...none.calls, ...two.calls]).toEqual([
			["status", "No queued messages to restore"],
			["status", "Restored 2 queued messages to editor"],
		]);
	});
});
