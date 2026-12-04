import { Container } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { BashExecutionComponent } from "../src/modes/interactive/components/bash-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import {
	createPromptInputState,
	flushPendingBash,
	type PromptInputHost,
	queueCompactionMessage,
	renderPendingArea,
	runBashCommand,
	submitFollowUp,
	submitPrompt,
} from "../src/modes/shared/prompt-input.ts";

beforeAll(() => initTheme("dark", false));

function fakeHost(session: Record<string, unknown> = {}) {
	const chat = new Container();
	const pendingArea = new Container();
	const editor = { text: "", getText: () => editor.text, setText: vi.fn(), addToHistory: vi.fn(), onSubmit: vi.fn() };
	const delivered: string[] = [];
	const host: PromptInputHost = {
		session: {
			isStreaming: false,
			isCompacting: false,
			isBashRunning: false,
			getSteeringMessages: () => [],
			getFollowUpMessages: () => [],
			prompt: vi.fn(async () => {}),
			executeBash: vi.fn(async (_command: string, onChunk: (chunk: string) => void) => {
				onChunk("out\n");
				return { exitCode: 0, cancelled: false, output: "out\n", truncated: false };
			}),
			extensionRunner: { emitUserBash: async () => undefined, getCommand: () => undefined },
			...session,
		} as never,
		sessionManager: { getCwd: () => process.cwd() } as never,
		tui: { requestRender: vi.fn() } as never,
		chat,
		pendingArea,
		state: createPromptInputState(),
		editor: () => editor,
		isExtensionCommand: () => false,
		runBashCommand: (command, exclude) => runBashCommand(host, command, exclude),
		flushPendingBash: () => flushPendingBash(host),
		queueCompactionMessage: (text, mode) => queueCompactionMessage(host, text, mode),
		leaveBashMode: vi.fn(),
		deliverInput: (text) => delivered.push(text),
		updatePendingMessagesDisplay: () => renderPendingArea(host),
		keyText: () => "alt+up",
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		showError: vi.fn(),
		requestRender: vi.fn(),
	};
	return { host, chat, pendingArea, editor, delivered };
}

describe("shared prompt input", () => {
	it("keeps bash output deferred while streaming visible until the next prompt moves it to the chat", async () => {
		const { host, chat, pendingArea, delivered } = fakeHost({ isStreaming: true });
		await submitPrompt(host, "!ls");
		const [bash] = host.state.pendingBash;
		expect(bash).toBeInstanceOf(BashExecutionComponent);
		expect(pendingArea.children).toContain(bash);
		expect(host.leaveBashMode).toHaveBeenCalledOnce();

		// A queue update redraws the pending area; the bash output stays.
		renderPendingArea(host);
		expect(pendingArea.children).toContain(bash);

		(host.session as unknown as { isStreaming: boolean }).isStreaming = false;
		await submitPrompt(host, "next");
		expect(pendingArea.children).not.toContain(bash);
		expect(chat.children).toContain(bash);
		expect(delivered).toEqual(["next"]);
	});

	it("refuses a second bash command while one runs and keeps the text", async () => {
		const { host, editor } = fakeHost({ isBashRunning: true });
		await submitPrompt(host, "!ls");
		expect(host.showWarning).toHaveBeenCalledWith("A bash command is already running. Press Esc to cancel it first.");
		expect(editor.setText).toHaveBeenCalledWith("!ls");
	});

	it("queues text while compacting and steers or follows up while streaming", async () => {
		const compacting = fakeHost({ isCompacting: true });
		await submitPrompt(compacting.host, "later");
		expect(compacting.host.state.compactionQueue).toEqual([{ text: "later", mode: "steer" }]);
		expect(compacting.host.showStatus).toHaveBeenCalledWith("Queued message for after compaction");

		const streaming = fakeHost({ isStreaming: true });
		streaming.editor.text = "follow";
		await submitFollowUp(streaming.host);
		expect(streaming.host.session.prompt).toHaveBeenCalledWith("follow", { streamingBehavior: "followUp" });
	});

	it("submits the follow-up key like Enter when idle", async () => {
		const { host, editor } = fakeHost();
		editor.text = " idle ";
		await submitFollowUp(host);
		expect(editor.onSubmit).toHaveBeenCalledWith("idle");
	});
});
