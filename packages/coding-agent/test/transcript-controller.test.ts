import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { type Component, Container, Spacer, Text } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { CustomEntryComponent } from "../src/modes/interactive/components/custom-entry.ts";
import type { StatusIndicator } from "../src/modes/interactive/components/status-indicator.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import {
	addCustomEntry,
	appendMessage,
	containerSink,
	handleSessionEvent,
	renderInitialTranscript,
	type TranscriptHost,
} from "../src/modes/shared/transcript-controller.ts";

beforeAll(() => initTheme("dark", false));

function fakeHost() {
	const chat = new Container();
	const indicators: string[] = [];
	const host = {
		chat: containerSink(chat),
		state: {
			pendingTools: new Map(),
			streamingComponent: undefined as AssistantMessageComponent | undefined,
			streamingMessage: undefined,
			entriesRenderedByBoundaryCompaction: new Set<string>(),
			releaseRetryEscape: undefined as (() => void) | undefined,
			releaseCompactionEscape: undefined as (() => void) | undefined,
		},
		tui: { requestRender: vi.fn() },
		session: {
			retryAttempt: 0,
			abortRetry: vi.fn(),
			extensionRunner: {
				getEntryRenderer: () => () => new Text("custom entry", 0, 0),
				getMessageRenderer: () => undefined,
			},
		},
		sessionManager: { getEntries: () => [], getBranch: () => [], getCwd: () => process.cwd() },
		settingsManager: { getShowTerminalProgress: () => false, getShowCacheMissNotices: () => false },
		hideThinkingBlock: () => false,
		hiddenThinkingLabel: () => "Thinking...",
		outputPad: () => 1,
		toolsExpanded: () => false,
		markdownTheme: () => getMarkdownTheme(),
		markdownTransformers: () => [],
		mentionLinks: () => undefined,
		pushEscapeHandler: vi.fn(() => vi.fn()),
		showStatusIndicator: vi.fn((indicator: StatusIndicator) => {
			indicators.push(indicator.kind);
			indicator.dispose();
		}),
		clearStatusIndicator: vi.fn((kind?: string) => indicators.push(`clear:${kind}`)),
		activeStatusIndicatorKind: () => undefined,
		workingVisible: () => true,
		showWorkingStatusIndicator: vi.fn(),
		setTerminalProgress: vi.fn(),
		updatePendingMessagesDisplay: vi.fn(),
		checkShutdownRequested: vi.fn(async () => {}),
		showError: vi.fn(),
		showStatus: vi.fn(),
		addToHistory: vi.fn(),
		requestRender: vi.fn(),
	};
	return { host, chat, indicators, run: (event: AgentSessionEvent) => handleSessionEvent(host as never, event) };
}

const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 1 });

describe("shared transcript controller", () => {
	it("puts a spacer before user messages except the first", () => {
		const { host, chat } = fakeHost();
		appendMessage(host as unknown as TranscriptHost, user("one"));
		appendMessage(host as unknown as TranscriptHost, user("two"), { populateHistory: true });
		expect(chat.children.map((child) => child.constructor)).toEqual([
			UserMessageComponent,
			Spacer,
			UserMessageComponent,
		]);
		expect(host.addToHistory).toHaveBeenCalledWith("two");
	});

	it("inserts custom entries before the streaming assistant message", async () => {
		const { host, chat, run } = fakeHost();
		await run({ type: "message_start", message: fauxAssistantMessage("streaming") });
		const streaming = host.state.streamingComponent as Component;
		expect(streaming).toBeInstanceOf(AssistantMessageComponent);
		const entry = { type: "custom", id: "c", parentId: null, timestamp: "", customType: "x", data: {} };
		addCustomEntry(host as unknown as TranscriptHost, entry as Extract<SessionEntry, { type: "custom" }>);
		expect(chat.children.indexOf(streaming)).toBe(chat.children.length - 1);
		expect(chat.children[chat.children.length - 2]).toBeInstanceOf(CustomEntryComponent);

		await run({ type: "agent_end", messages: [], willRetry: false });
		expect(chat.children).not.toContain(streaming);
		expect(host.state.streamingComponent).toBeUndefined();
	});

	it("keeps a retry escape until the retry ends and switches indicators for summarization retries", async () => {
		const { host, indicators, run } = fakeHost();
		const release = vi.fn();
		host.pushEscapeHandler.mockReturnValueOnce(release);
		await run({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: "busy" });
		expect(host.state.releaseRetryEscape).toBe(release);
		await run({ type: "auto_retry_end", success: true, attempt: 1 });
		expect(release).toHaveBeenCalledOnce();
		expect(host.state.releaseRetryEscape).toBeUndefined();

		await run({
			type: "summarization_retry_attempt_start",
			source: "branchSummary",
			attempt: 2,
		} as AgentSessionEvent);
		expect(indicators).toEqual(["retry", "clear:retry", "clear:retry", "branchSummary"]);
	});

	it("checks for a requested shutdown when the agent settles", async () => {
		const { host, run } = fakeHost();
		await run({ type: "agent_settled" } as AgentSessionEvent);
		expect(host.checkShutdownRequested).toHaveBeenCalledOnce();
	});
});

describe("renderInitialTranscript", () => {
	it("renders the branch and reports how often the session was compacted; no warning for a trusted project", () => {
		const { host, chat } = fakeHost();
		const compaction = { type: "compaction", id: "c" } as unknown as SessionEntry;
		Object.assign(host, { updateEditorBorderColor: vi.fn(), updateTerminalTitle: vi.fn() });
		Object.assign(host.sessionManager, { buildContextEntries: () => [], getEntries: () => [compaction, compaction] });
		Object.assign(host.settingsManager, { isProjectTrusted: () => true });
		renderInitialTranscript(host as unknown as TranscriptHost);
		expect(chat.children).toHaveLength(0);
		expect(host.showStatus).toHaveBeenCalledWith("Session compacted 2 times");
	});
});
