import { beforeAll, describe, expect, jest, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent/core/agent-session";
import type { SessionEntry } from "@earendil-works/pi-coding-agent/core/session-manager";
import type { StatusIndicator } from "@earendil-works/pi-coding-agent/modes/interactive/components/status-indicator";
import { InteractiveMode } from "@earendil-works/pi-coding-agent/modes/interactive/interactive-mode";
import { StatusSlot, type StatusSlotHost } from "@earendil-works/pi-coding-agent/modes/interactive/status-slot";
import { getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent/modes/interactive/theme/theme";
import { EditorKeys, type EditorKeysHost } from "@earendil-works/pi-coding-agent/modes/shared/editor-keys";
import { EscapeHandlerStack } from "@earendil-works/pi-coding-agent/modes/shared/escape-stack";
import type { Component } from "@earendil-works/pi-tui";
import { OpenTuiMode } from "../../src/mode/opentui-mode.ts";

beforeAll(() => initTheme("dark", false));

const timestamp = "2026-11-03T00:00:00.000Z";
const retained: SessionEntry = {
	type: "message",
	id: "user",
	parentId: null,
	timestamp,
	message: { role: "user", content: "retained", timestamp: 1 },
};
const compacted: SessionEntry = {
	type: "compaction",
	id: "compact",
	parentId: "user",
	timestamp,
	summary: "summary",
	firstKeptEntryId: "user",
	tokensBefore: 100,
};
const after: SessionEntry = {
	type: "custom",
	id: "after",
	parentId: "compact",
	timestamp,
	customType: "state",
	data: {},
};

function adapter(prototype: object) {
	const trace: unknown[] = [];
	const tool = {
		updateArgs: (args: unknown) => trace.push(["args", args]),
		updateResult: (result: unknown, partial?: boolean) => trace.push(["result", result, partial]),
		setArgsComplete: () => trace.push(["complete"]),
		markExecutionStarted: () => trace.push(["started"]),
	};
	// Both frontends render through the shared transcript controller; the chat records what it receives.
	const children: Component[] = [];
	const chat = {
		children,
		clear: () => trace.push(["clear"]),
		addChild: (component: Component) => trace.push(["add", component.constructor.name]),
		removeChild: () => {},
		insertBefore: () => {},
	};
	const mode = Object.setPrototypeOf(
		{
			isInitialized: true,
			stopped: false,
			ui: { requestRender: () => {} },
			tui: { requestRender: () => {} },
			requestRender: () => {},
			escapeStack: new EscapeHandlerStack(),
			// Indicators are disposed at once so countdown timers never leak.
			showStatusIndicator: (indicator: StatusIndicator) => indicator.dispose(),
			setStatusIndicator: (indicator: StatusIndicator) => indicator.dispose(),
			restoreQueuedMessagesToEditor: () => trace.push(["escape", "main"]),
			// Both frontends use the shared editor keys; built over this fake below.
			keys: undefined as unknown as EditorKeys,
			footer: { invalidate: () => {} },
			settingsManager: {
				getShowTerminalProgress: () => false,
				getShowCacheMissNotices: () => false,
				getShowImages: () => false,
				getImageWidthCells: () => 60,
			},
			getMarkdownThemeWithSettings: () => getMarkdownTheme(),
			getMarkdownTransformers: () => [],
			getMentionLinks: () => undefined,
			hideThinkingBlock: false,
			hiddenThinkingLabel: "Thinking...",
			outputPad: 1,
			toolOutputExpanded: false,
			chatContainer: chat,
			transcript: { chat, clear: chat.clear },
			defaultEditor: {},
			transcriptState: {
				pendingTools: new Map([["call", tool]]),
				entriesRenderedByBoundaryCompaction: new Set<string>(),
				streamingComponent: {
					updateContent: (message: { stopReason: string; errorMessage?: string }, streaming: boolean) =>
						trace.push(["content", message.stopReason, message.errorMessage, streaming]),
				},
				releaseRetryEscape: undefined,
				releaseCompactionEscape: undefined,
			},
			session: {
				retryAttempt: 2,
				isStreaming: true,
				abortRetry: () => trace.push(["escape", "abortRetry"]),
				abortCompaction: () => trace.push(["escape", "abortCompaction"]),
				extensionRunner: { getEntryRenderer: () => undefined, getMessageRenderer: () => undefined },
			},
			sessionManager: {
				buildContextEntries: () => [compacted, retained, after],
				getBranch: () => [retained, compacted, after],
				getEntries: () => [],
				getCwd: () => process.cwd(),
			},
			clearStatusIndicator: (kind: string) => trace.push(["status-clear", kind]),
			// The built-in TUI keeps its indicator in a status slot.
			status: {
				show: (indicator: StatusIndicator) => indicator.dispose(),
				clear: (kind: string) => trace.push(["status-clear", kind]),
				showWorking: () => {},
				activeKind: undefined,
				workingVisible: undefined,
				hiddenThinkingLabel: "Thinking...",
			},
			showError: (text: string) => trace.push(["error", text]),
			showStatus: (text: string) => trace.push(["status", text]),
			flushCompactionQueue: async (options: unknown) => {
				trace.push(["flush", options]);
			},
		},
		prototype,
	);
	mode.keys = new EditorKeys({
		escapeStack: mode.escapeStack,
		session: () => mode.session,
		editor: () => ({ getText: () => "" }),
		isBashMode: () => false,
		restoreQueuedMessagesToEditor: (options?: { abort?: boolean }) => mode.restoreQueuedMessagesToEditor(options),
	} as unknown as EditorKeysHost);
	return { mode, trace };
}

/** Runs events through both frontends; the string "escape" presses Escape between events. */
async function drive(events: Array<AgentSessionEvent | "escape">) {
	const results = [];
	for (const prototype of [InteractiveMode.prototype, OpenTuiMode.prototype]) {
		const state = adapter(prototype);
		for (const event of events) {
			if (event === "escape") state.mode.keys.escape();
			else await Reflect.get(prototype, "handleEvent").call(state.mode, structuredClone(event));
		}
		results.push(state);
	}
	expect(results[1].trace).toEqual(results[0].trace);
	return results[0];
}

describe("native business-event adapter parity", () => {
	for (const stopReason of ["stop", "error", "aborted"] as const)
		test(`assistant completion: ${stopReason}`, async () => {
			const result = await drive([
				{
					type: "message_end",
					message: fauxAssistantMessage("reply", {
						stopReason,
						errorMessage: stopReason === "error" ? "failed" : undefined,
					}),
				},
			]);
			if (stopReason === "stop") expect(result.trace).toContainEqual(["complete"]);
			else expect(result.mode.transcriptState.pendingTools.size).toBe(0);
		});
	test("streams arguments, starts execution, updates output and removes a finished tool", async () => {
		const message = fauxAssistantMessage(fauxToolCall("read", { path: "file.ts" }, { id: "call" }));
		const result = await drive([
			{
				type: "message_update",
				message,
				assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "{}", partial: message },
			},
			{ type: "tool_execution_start", toolCallId: "call", toolName: "read", args: { path: "file.ts" } },
			{
				type: "tool_execution_update",
				toolCallId: "call",
				toolName: "read",
				args: { path: "file.ts" },
				partialResult: { content: [], details: {} },
			},
			{
				type: "tool_execution_end",
				toolCallId: "call",
				toolName: "read",
				result: { content: [], details: {} },
				isError: false,
			},
		]);
		expect(result.mode.transcriptState.pendingTools.size).toBe(0);
		expect(result.trace.filter((item) => Array.isArray(item) && item[0] === "started")).toHaveLength(1);
	});
	test("rebuilds around a compaction boundary and suppresses already rendered appended entries", async () => {
		const result = await drive([
			{ type: "entry_appended", entry: compacted },
			{ type: "entry_appended", entry: after },
		]);
		expect(result.trace[0]).toEqual(["clear"]);
		expect(result.trace).toContainEqual(["add", "UserMessageComponent"]);
		expect(result.trace).toContainEqual(["add", "CompactionSummaryMessageComponent"]);
		// The appended entry was already rendered by the rebuild: its event is skipped exactly once.
		expect(result.mode.transcriptState.entriesRenderedByBoundaryCompaction.size).toBe(0);
	});
	for (const reason of ["manual", "threshold", "overflow"] as const)
		test(`cancels and flushes once: ${reason}`, async () => {
			const result = await drive([
				{ type: "compaction_end", reason, aborted: true, willRetry: reason === "overflow", result: undefined },
			]);
			expect(result.trace).toContainEqual([
				reason === "manual" ? "error" : "status",
				reason === "manual" ? "Compaction cancelled" : "Auto-compaction cancelled",
			]);
			expect(result.trace.filter((item) => Array.isArray(item) && item[0] === "flush")).toHaveLength(1);
		});
	test("keeps retry failure wording and cleanup order", async () => {
		const result = await drive([{ type: "auto_retry_end", success: false, attempt: 2, finalError: "failed" }]);
		expect(result.trace).toContainEqual(["error", "Retry failed after 2 attempts: failed"]);
	});
	test("retry countdown ticks every second and a second auto_retry_start replaces the indicator", async () => {
		jest.useFakeTimers();
		try {
			const traces = [];
			for (const prototype of [InteractiveMode.prototype, OpenTuiMode.prototype]) {
				const { mode } = adapter(prototype);
				// Use the real show/setStatusIndicator so replacement disposes the previous countdown.
				delete mode.showStatusIndicator;
				delete mode.setStatusIndicator;
				let shown: Component | undefined;
				const statusContainer = {
					clear: () => {
						shown = undefined;
					},
					addChild: (child: Component) => {
						shown = child;
					},
				};
				Object.assign(mode, { statusContainer, setEditorWorkingStatusIndicator: () => false });
				mode.status = new StatusSlot({
					ui: mode.ui,
					statusContainer,
					chat: mode.chatContainer,
					defaultEditor: { setWorkingStatusIndicator: () => {} },
					transcriptState: mode.transcriptState,
					editor: () => ({}),
					session: () => mode.session,
					isRegularMode: () => false,
					showTerminalProgress: () => false,
				} as unknown as StatusSlotHost);
				const handle = (event: AgentSessionEvent) => Reflect.get(prototype, "handleEvent").call(mode, event);
				const text = () =>
					stripVTControlCharacters((shown?.render(120) ?? []).join("\n")).match(
						/Retrying \(\d\/\d\) in \d+s/,
					)?.[0];
				const trace: unknown[] = [];
				await handle({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 3000, errorMessage: "x" });
				const first = shown;
				trace.push(text());
				jest.advanceTimersByTime(1000);
				trace.push(text());
				jest.advanceTimersByTime(1000);
				trace.push(text());
				await handle({ type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 2000, errorMessage: "x" });
				trace.push(shown === first, text());
				jest.advanceTimersByTime(1000);
				trace.push(text(), stripVTControlCharacters(first?.render(120).join("\n") ?? "").includes("in 1s"));
				(shown as StatusIndicator | undefined)?.dispose();
				traces.push(trace);
			}
			expect(traces[1]).toEqual(traces[0]);
			expect(traces[0]).toEqual([
				"Retrying (1/3) in 3s",
				"Retrying (1/3) in 2s",
				"Retrying (1/3) in 1s",
				false,
				"Retrying (2/3) in 2s",
				"Retrying (2/3) in 1s",
				// The replaced indicator's countdown stopped at 1s instead of ticking on.
				true,
			]);
		} finally {
			jest.useRealTimers();
		}
	});
	test("footer provider count after the startup refresh: available snapshot, then scoped models", () => {
		const counts = (scopedModels: Array<{ model: { provider: string } }>) =>
			[InteractiveMode.prototype, OpenTuiMode.prototype].map((prototype) => {
				let count: number | undefined;
				const mode = {
					footerDataProvider: {
						setAvailableProviderCount: (value: number) => {
							count = value;
						},
					},
					session: {
						scopedModels,
						modelRuntime: {
							getAvailableSnapshot: () => [{ provider: "a" }, { provider: "b" }, { provider: "a" }],
						},
					},
				};
				Reflect.get(prototype, "updateAvailableProviderCount").call(mode);
				return count;
			});
		expect(counts([])).toEqual([2, 2]);
		expect(counts([{ model: { provider: "c" } }])).toEqual([1, 1]);
	});
	const escapes = (trace: unknown[]) => trace.filter((item) => Array.isArray(item) && item[0] === "escape");
	test("Escape cancels the second consecutive retry and returns to the main handler afterwards", async () => {
		const retry = (attempt: number): AgentSessionEvent => ({
			type: "auto_retry_start",
			attempt,
			maxAttempts: 3,
			delayMs: 1000,
			errorMessage: "overloaded",
		});
		const result = await drive([
			{ type: "agent_start" },
			retry(1),
			retry(2),
			"escape",
			{ type: "auto_retry_end", success: true, attempt: 2 },
			"escape",
		]);
		expect(escapes(result.trace)).toEqual([
			["escape", "abortRetry"],
			["escape", "main"],
		]);
	});
	test("Escape aborts a running compaction and returns to the main handler after compaction_end", async () => {
		const result = await drive([
			{ type: "compaction_start", reason: "manual" },
			"escape",
			{ type: "compaction_end", reason: "manual", aborted: true, willRetry: false, result: undefined },
			"escape",
		]);
		expect(escapes(result.trace)).toEqual([
			["escape", "abortCompaction"],
			["escape", "main"],
		]);
	});
});
