import type * as Tui from "@earendil-works/pi-tui";
import { afterEach, expect, test, vi } from "vitest";
import { EditorKeys, type EditorKeysHost } from "../src/modes/shared/editor-keys.ts";

const readClipboardText = vi.hoisted(() => vi.fn<() => Promise<string | null>>());
vi.mock("@earendil-works/pi-tui", async (importOriginal) => ({
	...(await importOriginal<typeof Tui>()),
	getNativeClipboard: () => ({
		async getImage() {
			throw new Error("Native clipboard operation failed");
		},
	}),
}));
vi.mock("../src/utils/clipboard.ts", () => ({ copyToClipboard: vi.fn(), readClipboardText }));
vi.mock("../src/utils/clipboard-command.ts", () => ({ runClipboardCommand: vi.fn(async () => undefined) }));
afterEach(() => vi.unstubAllEnvs());

test("native image errors abort paste without reading text or changing the editor", async () => {
	vi.stubEnv("TERMUX_VERSION", "");
	const context = {
		editor: { insertTextAtCursor: vi.fn() },
		ui: { requestRender: vi.fn() },
	};
	const keys = new EditorKeys({
		editor: () => context.editor,
		requestRender: () => context.ui.requestRender(),
	} as unknown as EditorKeysHost);
	await keys.pasteClipboard();
	expect(readClipboardText).not.toHaveBeenCalled();
	expect(context.editor.insertTextAtCursor).not.toHaveBeenCalled();
	expect(context.ui.requestRender).not.toHaveBeenCalled();
});
