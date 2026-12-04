import type { Component } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import type { StatusIndicator } from "../src/modes/interactive/components/status-indicator.ts";
import type { TreeSelectorComponent } from "../src/modes/interactive/components/tree-selector.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import type { CommandContext } from "../src/modes/shared/commands/context.ts";
import { showTreeSelector } from "../src/modes/shared/commands/navigation-commands.ts";
import { EditorKeys, type EditorKeysHost } from "../src/modes/shared/editor-keys.ts";
import { EscapeHandlerStack } from "../src/modes/shared/escape-stack.ts";
import { createTranscriptState } from "../src/modes/shared/transcript-controller.ts";
import { assistantMsg, userMsg } from "./utilities.ts";

type Step = AgentSessionEvent | "escape";

const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
	event: AgentSessionEvent,
) => Promise<void>;
/** The shared Escape key over a fake mode: its escape stack, session and queue restore. */
function pressEscape(mode: {
	escapeStack: EscapeHandlerStack;
	session: unknown;
	editor?: { getText(): string };
	restoreQueuedMessagesToEditor?: (options?: { abort?: boolean }) => unknown;
}): void {
	new EditorKeys({
		escapeStack: mode.escapeStack,
		session: () => mode.session,
		editor: () => mode.editor ?? { getText: () => "" },
		isBashMode: () => false,
		restoreQueuedMessagesToEditor: (options?: { abort?: boolean }) =>
			mode.restoreQueuedMessagesToEditor?.(options) ?? 0,
	} as unknown as EditorKeysHost).escape();
}

function retryStart(attempt: number): AgentSessionEvent {
	return { type: "auto_retry_start", attempt, maxAttempts: 3, delayMs: 1000, errorMessage: "overloaded" };
}
const retryEnd: AgentSessionEvent = { type: "auto_retry_end", success: true, attempt: 2 };

/** Drives the real handleEvent and the shared Escape key on a minimal fake `this` and records Escape outcomes. */
async function drive(steps: Step[]): Promise<string[]> {
	const calls: string[] = [];
	const fake = {
		isInitialized: true,
		escapeStack: new EscapeHandlerStack(),
		footer: { invalidate() {} },
		transcriptState: createTranscriptState(),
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
		status: {
			show: (indicator: StatusIndicator) => indicator.dispose(),
			clear() {},
			showWorking() {},
			activeKind: undefined,
			workingVisible: false,
		},
		showError() {},
		showStatus() {},
		flushCompactionQueue: async () => {},
		checkShutdownRequested: async () => {},
	};
	for (const step of steps) {
		if (step === "escape") pressEscape(fake);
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
		const session = {
			sessionManager,
			isStreaming: false,
			isCompacting: false,
			isBashRunning: false,
			abortBranchSummary: () => calls.push("abortBranchSummary"),
			navigateTree: vi.fn(async () => {
				pressEscape(mode);
				return { aborted: true };
			}),
		};
		// The shared Escape key on a minimal fake mode; /tree is the shared command.
		const mode = { escapeStack: new EscapeHandlerStack(), session, editor: { getText: () => "text" } };
		const ctx = {
			session,
			settingsManager: SettingsManager.inMemory(),
			terminalRows: () => 24,
			requestRender() {},
			showSelector: (create: (done: () => void) => { component: Component }) => {
				selector = create(() => {}).component as TreeSelectorComponent;
			},
			select: async () => "Summarize",
			pushEscapeHandler: (handler: () => void) => mode.escapeStack.push(handler),
			showBranchSummaryIndicator() {},
			clearStatusIndicator() {},
			showStatus() {},
			showError() {},
		};
		showTreeSelector(ctx as unknown as CommandContext);
		await selector!.getTreeList().onSelect!(targetId);

		expect(session.navigateTree).toHaveBeenCalledOnce();
		expect(calls).toEqual(["abortBranchSummary"]);
		expect(mode.escapeStack.size).toBe(0);
	});
});
