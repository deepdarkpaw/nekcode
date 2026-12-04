import type { Container, TUI } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import type { CustomEditor } from "../../../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { StatusSlot } from "../../../src/modes/interactive/status-slot.ts";
import { createTranscriptState } from "../../../src/modes/shared/transcript-controller.ts";

/** What `rebindCurrentSession` reads from the mode; the status slot is real. */
type RebindContext = {
	session: { isStreaming: boolean };
	status: StatusSlot;
	settingsManager: { getShowTerminalProgress: () => boolean };
	ui: { requestRender: () => void; terminal: { setProgress: (active: boolean) => void } };
	showWorking: ReturnType<typeof vi.fn>;
	unsubscribe?: () => void;
	applyRuntimeSettings: () => void;
	renderCurrentSessionState: () => void;
	bindCurrentSessionExtensions: () => Promise<void>;
	subscribeToAgent: () => void;
	updateAvailableProviderCount: () => Promise<void>;
	updateEditorBorderColor: () => void;
	updateTerminalTitle: () => void;
};

type InteractiveModePrototype = {
	rebindCurrentSession(this: RebindContext, options?: { renderBeforeBind?: boolean }): Promise<void>;
};

const prototype = InteractiveMode.prototype as unknown as InteractiveModePrototype;

/** A mode whose session binding resumes a run (`resumes`), as reopening a session stopped mid-run does. */
function createContext(resumes: boolean, workingVisible = true): RebindContext {
	const session = { isStreaming: false };
	const ui = { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } };
	const status = new StatusSlot({
		ui: ui as unknown as TUI,
		statusContainer: {} as Container,
		chat: {} as Container,
		defaultEditor: {} as CustomEditor,
		transcriptState: createTranscriptState(),
		editor: () => ({}) as CustomEditor,
		session: () => session as AgentSession,
		isRegularMode: () => true,
		showTerminalProgress: () => true,
	});
	status.workingVisible = workingVisible;
	const showWorking = vi.spyOn(status, "showWorking").mockImplementation(() => {});
	const context: RebindContext = {
		session,
		status,
		showWorking: showWorking as unknown as ReturnType<typeof vi.fn>,
		settingsManager: { getShowTerminalProgress: () => true },
		ui,
		applyRuntimeSettings: () => {},
		renderCurrentSessionState: () => {},
		bindCurrentSessionExtensions: async () => {
			context.session.isStreaming = resumes;
		},
		subscribeToAgent: () => {},
		updateAvailableProviderCount: async () => {},
		updateEditorBorderColor: () => {},
		updateTerminalTitle: () => {},
	};
	return context;
}

describe("resumed run status after session binding", () => {
	it.each([{ renderBeforeBind: false }, { renderBeforeBind: true }])(
		"shows Working for a run resumed while binding (%o)",
		async (options) => {
			const context = createContext(true);

			await prototype.rebindCurrentSession.call(context, options);

			expect(context.showWorking).toHaveBeenCalledTimes(1);
			expect(context.ui.terminal.setProgress).toHaveBeenCalledWith(true);
		},
	);

	it("shows nothing when no run was resumed", async () => {
		const context = createContext(false);

		await prototype.rebindCurrentSession.call(context);

		expect(context.showWorking).not.toHaveBeenCalled();
		expect(context.ui.terminal.setProgress).not.toHaveBeenCalled();
	});

	it("keeps a hidden working indicator hidden", async () => {
		const context = createContext(true, false);

		await prototype.rebindCurrentSession.call(context);

		expect(context.showWorking).not.toHaveBeenCalled();
		expect(context.ui.terminal.setProgress).toHaveBeenCalledWith(true);
	});
});
