import { Container } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import type { StatusIndicator } from "../src/modes/interactive/components/status-indicator.ts";
import type { TreeSelectorComponent } from "../src/modes/interactive/components/tree-selector.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { EscapeHandlerStack } from "../src/modes/shared/escape-stack.ts";
import { assistantMsg, userMsg } from "./utilities.ts";

type Step = AgentSessionEvent | "escape";

const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
	event: AgentSessionEvent,
) => Promise<void>;
const handleEscape = Reflect.get(InteractiveMode.prototype, "handleEscape") as () => void;

function retryStart(attempt: number): AgentSessionEvent {
	return { type: "auto_retry_start", attempt, maxAttempts: 3, delayMs: 1000, errorMessage: "overloaded" };
}
const retryEnd: AgentSessionEvent = { type: "auto_retry_end", success: true, attempt: 2 };

/** Drives the real handleEvent/handleEscape on a minimal fake `this` and records Escape outcomes. */
async function drive(steps: Step[]): Promise<string[]> {
	const calls: string[] = [];
	const fake = {
		isInitialized: true,
		escapeStack: new EscapeHandlerStack(),
		footer: { invalidate() {} },
		pendingTools: new Map(),
		settingsManager: { getShowTerminalProgress: () => false },
		ui: { requestRender() {}, terminal: { setProgress() {} } },
		chatContainer: { clear() {}, addChild() {}, removeChild() {} },
		session: {
			isStreaming: true,
			abortRetry: () => calls.push("abortRetry"),
			abortCompaction: () => calls.push("abortCompaction"),
		},
		restoreQueuedMessagesToEditor: () => calls.push("main"),
		// Dispose indicators immediately so countdown timers never leak.
		showStatusIndicator: (indicator: StatusIndicator) => indicator.dispose(),
		clearStatusIndicator() {},
		showError() {},
		showStatus() {},
		flushCompactionQueue: async () => {},
		checkShutdownRequested: async () => {},
		workingVisible: false,
	};
	for (const step of steps) {
		if (step === "escape") handleEscape.call(fake);
		else await handleEvent.call(fake, step);
	}
	return calls;
}

describe("InteractiveMode Escape stack", () => {
	beforeAll(() => initTheme("dark"));

	it("aborts the retry after two consecutive auto_retry_start events", async () => {
		expect(await drive([{ type: "agent_start" }, retryStart(1), retryStart(2), "escape"])).toEqual(["abortRetry"]);
	});

	it("aborts the retry after three consecutive auto_retry_start events", async () => {
		expect(await drive([{ type: "agent_start" }, retryStart(1), retryStart(2), retryStart(3), "escape"])).toEqual([
			"abortRetry",
		]);
	});

	it("returns to the main handler after auto_retry_end", async () => {
		expect(await drive([{ type: "agent_start" }, retryStart(1), retryStart(2), retryEnd, "escape"])).toEqual([
			"main",
		]);
	});

	it("returns to the main handler when the next run starts", async () => {
		expect(
			await drive([
				{ type: "agent_start" },
				retryStart(1),
				retryStart(2),
				{ type: "agent_start" },
				"escape",
				retryEnd,
				"escape",
			]),
		).toEqual(["main", "main"]);
	});

	it("aborts compaction, then returns to the main handler after compaction_end", async () => {
		expect(
			await drive([
				{ type: "compaction_start", reason: "manual" },
				"escape",
				{ type: "compaction_end", reason: "manual", aborted: true, willRetry: false, result: undefined },
				"escape",
			]),
		).toEqual(["abortCompaction", "main"]);
	});

	it("keeps interleaved retry and compaction handlers independent", async () => {
		expect(
			await drive([
				retryStart(1),
				{ type: "compaction_start", reason: "threshold" },
				retryEnd,
				"escape",
				{ type: "compaction_end", reason: "threshold", aborted: true, willRetry: false, result: undefined },
				"escape",
			]),
		).toEqual(["abortCompaction", "main"]);
		expect(
			await drive([
				{ type: "compaction_start", reason: "overflow" },
				retryStart(1),
				{ type: "compaction_end", reason: "overflow", aborted: true, willRetry: true, result: undefined },
				"escape",
				retryEnd,
				"escape",
			]),
		).toEqual(["abortRetry", "main"]);
	});

	it("aborts branch summarization during /tree navigation and restores the main handler", async () => {
		const sessionManager = SessionManager.inMemory();
		const targetId = sessionManager.appendMessage(userMsg("first"));
		sessionManager.appendMessage(assistantMsg("reply"));
		const calls: string[] = [];
		let selector: TreeSelectorComponent | undefined;
		let fake: Record<string, unknown> & { escapeStack: EscapeHandlerStack };
		const navigateTree = vi.fn(async () => {
			Reflect.apply(handleEscape, fake, []);
			return { aborted: true };
		});
		fake = {
			escapeStack: new EscapeHandlerStack(),
			sessionManager,
			settingsManager: SettingsManager.inMemory(),
			session: {
				isStreaming: false,
				isCompacting: false,
				isBashRunning: false,
				abortBranchSummary: () => calls.push("abortBranchSummary"),
				navigateTree,
			},
			editor: { getText: () => "text", setText() {} },
			chatContainer: new Container(),
			ui: { terminal: { rows: 24 }, requestRender() {} },
			showSelector: (create: (done: () => void) => { component: TreeSelectorComponent }) => {
				selector = create(() => {}).component;
			},
			showExtensionSelector: async () => "Summarize",
			showStatusIndicator: (indicator: StatusIndicator) => indicator.dispose(),
			clearStatusIndicator() {},
			showStatus() {},
			showError() {},
			// Re-showing the selector after an aborted summary is not under test.
			showTreeSelector() {},
		};
		Reflect.apply(Reflect.get(InteractiveMode.prototype, "showTreeSelector"), fake, []);
		await selector!.getTreeList().onSelect!(targetId);

		expect(navigateTree).toHaveBeenCalledOnce();
		expect(calls).toEqual(["abortBranchSummary"]);
		expect(fake.escapeStack.size).toBe(0);
	});
});
