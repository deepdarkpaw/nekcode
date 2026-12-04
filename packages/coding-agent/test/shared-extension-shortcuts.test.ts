import { describe, expect, test, vi } from "vitest";
import type { ExtensionContext, ExtensionRunner } from "../src/core/extensions/index.ts";
import { bindExtensionShortcuts, builtInCommandConflictDiagnostics } from "../src/modes/shared/extension-shortcuts.ts";

const keybindings = { getEffectiveConfig: () => ({}) as never };

function runner(shortcuts: Map<string, { handler: (ctx: ExtensionContext) => unknown }>): ExtensionRunner {
	return { getShortcuts: () => shortcuts } as unknown as ExtensionRunner;
}

describe("shared extension shortcuts", () => {
	test("clears a previous session's handler when the new runner registers none", () => {
		const editor: { onExtensionShortcut?: (data: string) => boolean } = { onExtensionShortcut: () => true };
		bindExtensionShortcuts(editor, runner(new Map()), keybindings, () => ({}) as ExtensionContext, vi.fn());
		expect(editor.onExtensionShortcut).toBeUndefined();
	});

	test("runs the matching handler asynchronously and reports failures", async () => {
		const editor: { onExtensionShortcut?: (data: string) => boolean } = {};
		const showError = vi.fn();
		const context = { cwd: "/x" } as ExtensionContext;
		const handler = vi.fn(async () => {
			throw new Error("boom");
		});
		bindExtensionShortcuts(editor, runner(new Map([["ctrl+k", { handler }]])), keybindings, () => context, showError);
		expect(editor.onExtensionShortcut?.("\x0b")).toBe(true);
		expect(editor.onExtensionShortcut?.("x")).toBe(false);
		expect(handler).toHaveBeenCalledWith(context);
		await vi.waitFor(() => expect(showError).toHaveBeenCalledWith("Shortcut handler error: boom"));
	});

	test("warns about extension commands that collide with built-ins", () => {
		const commands = [
			{ name: "model", invocationName: "model", sourceInfo: { path: "/a.ts" } },
			{ name: "tree", invocationName: "tree:ext", sourceInfo: { path: "/b.ts" } },
			{ name: "mine", invocationName: "mine", sourceInfo: { path: "/c.ts" } },
		];
		const diagnostics = builtInCommandConflictDiagnostics({ getRegisteredCommands: () => commands } as never);
		expect(diagnostics).toEqual([
			{
				type: "warning",
				message:
					"Extension command '/model' conflicts with built-in interactive command. Skipping in autocomplete.",
				path: "/a.ts",
			},
			{
				type: "warning",
				message: "Extension command '/tree' conflicts with built-in interactive command. Available as '/tree:ext'.",
				path: "/b.ts",
			},
		]);
	});
});
