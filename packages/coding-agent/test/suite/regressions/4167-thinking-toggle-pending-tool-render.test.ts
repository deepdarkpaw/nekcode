import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { Container, type TUI } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import type { SessionEntry } from "../../../src/core/session-manager.ts";
import type { ToolExecutionComponent } from "../../../src/modes/interactive/components/tool-execution.ts";
import { getMarkdownTheme, initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import {
	containerSink,
	handleSessionEvent,
	renderSessionEntries,
	type TranscriptHost,
} from "../../../src/modes/shared/transcript-controller.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";

const TOOL_CALL_ID = "tool-4167";
const TOOL_NAME = "slow_tool";

const EMPTY_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		total: 0,
	},
};

/** A transcript host like the interactive mode's, rendering into a plain container. */
function createFakeTranscriptHost() {
	const chatContainer = new Container();
	const host = {
		chat: containerSink(chatContainer),
		state: {
			pendingTools: new Map<string, ToolExecutionComponent>(),
			streamingComponent: undefined,
			streamingMessage: undefined,
			entriesRenderedByBoundaryCompaction: new Set<string>(),
			releaseRetryEscape: undefined,
			releaseCompactionEscape: undefined,
		},
		tui: { requestRender: vi.fn() } as unknown as TUI,
		settingsManager: {
			getShowImages: () => false,
			getImageWidthCells: () => 60,
			getShowCacheMissNotices: () => false,
		},
		sessionManager: { getCwd: () => process.cwd(), getEntries: () => [] },
		session: { retryAttempt: 0, getToolDefinition: () => undefined },
		hideThinkingBlock: () => false,
		hiddenThinkingLabel: () => "Thinking...",
		outputPad: () => 1,
		toolsExpanded: () => false,
		markdownTheme: () => getMarkdownTheme(),
		markdownTransformers: () => [],
		updateEditorBorderColor: vi.fn(),
		requestRender: vi.fn(),
	};
	return { host: host as unknown as TranscriptHost, chatContainer, pendingTools: host.state.pendingTools };
}

function createAssistantToolCallMessage(): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: TOOL_CALL_ID,
				name: TOOL_NAME,
				arguments: { delayMs: 10_000 },
			},
		],
		api: "test-api",
		provider: "test-provider",
		model: "test-model",
		usage: EMPTY_USAGE,
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

function createToolResultMessage(text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: TOOL_CALL_ID,
		toolName: TOOL_NAME,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: Date.now(),
	};
}

function createSessionEntries(messages: AgentMessage[]): SessionEntry[] {
	let parentId: string | null = null;
	return messages.map((message, index) => {
		const entry: SessionEntry = {
			type: "message",
			id: `entry-${index}`,
			parentId,
			timestamp: new Date().toISOString(),
			message,
		};
		parentId = entry.id;
		return entry;
	});
}

function renderChat(container: Container): string {
	return stripAnsi(container.render(120).join("\n"));
}

describe("renderSessionEntries (shared transcript controller)", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	test("keeps unresolved rendered tool calls registered for live completion events", async () => {
		const { host, chatContainer, pendingTools } = createFakeTranscriptHost();

		renderSessionEntries(host, createSessionEntries([createAssistantToolCallMessage()]));

		expect(pendingTools.has(TOOL_CALL_ID)).toBe(true);

		await handleSessionEvent(host, {
			type: "tool_execution_end",
			toolCallId: TOOL_CALL_ID,
			toolName: TOOL_NAME,
			result: { content: [{ type: "text", text: "FINAL_RESULT" }], details: undefined },
			isError: false,
		});

		expect(pendingTools.has(TOOL_CALL_ID)).toBe(false);
		expect(renderChat(chatContainer)).toContain("FINAL_RESULT");
	});

	test("does not keep completed historical tool calls registered as pending", () => {
		const { host, chatContainer, pendingTools } = createFakeTranscriptHost();

		renderSessionEntries(
			host,
			createSessionEntries([createAssistantToolCallMessage(), createToolResultMessage("HISTORICAL_RESULT")]),
		);

		expect(pendingTools.size).toBe(0);
		expect(renderChat(chatContainer)).toContain("HISTORICAL_RESULT");
	});
});
