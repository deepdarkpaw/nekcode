import { describe, expect, it, vi } from "vitest";
import { cloneCommand } from "../src/modes/shared/commands/branch-commands.ts";
import type { CommandContext } from "../src/modes/shared/commands/context.ts";

function cloneContext(leafId: string | null) {
	return {
		session: { sessionManager: { getLeafId: () => leafId } },
		runtimeHost: {
			fork: vi.fn(async (_entryId: string, _options?: { position?: "before" | "at" }) => ({ cancelled: false })),
		},
		setEditorText: vi.fn(),
		showStatus: vi.fn(),
		showError: vi.fn(),
		requestRender: vi.fn(),
	};
}

async function runClone(context: ReturnType<typeof cloneContext>): Promise<void> {
	await cloneCommand.run(context as unknown as CommandContext, { args: undefined, text: "/clone" });
}

describe("/clone (shared by both frontends)", () => {
	it("clones the current leaf into a new session", async () => {
		const context = cloneContext("leaf-123");

		await runClone(context);

		expect(context.runtimeHost.fork).toHaveBeenCalledWith("leaf-123", { position: "at" });
		expect(context.setEditorText).toHaveBeenCalledWith("");
		expect(context.showStatus).toHaveBeenCalledWith("Cloned to new session");
		expect(context.showError).not.toHaveBeenCalled();
		expect(context.requestRender).not.toHaveBeenCalled();
	});

	it("shows a status message when there is nothing to clone", async () => {
		const context = cloneContext(null);

		await runClone(context);

		expect(context.runtimeHost.fork).not.toHaveBeenCalled();
		expect(context.showStatus).toHaveBeenCalledWith("Nothing to clone yet");
		expect(context.showError).not.toHaveBeenCalled();
	});
});
