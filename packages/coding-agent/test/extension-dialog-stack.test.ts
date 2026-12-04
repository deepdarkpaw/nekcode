import { type Component, Container } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { type ExtensionUIHost, InteractiveExtensionUI } from "../src/modes/interactive/extension-ui-host.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

function fixture() {
	const editor = { render: () => [], invalidate() {}, getText: () => "draft", setText: vi.fn() };
	const mode = Object.assign(Object.create(InteractiveMode.prototype), {
		editor,
		defaultEditor: { ...editor },
		editorContainer: new Container(),
		ui: { setFocus: vi.fn(), requestRender: vi.fn() },
		disposeActiveSelector: vi.fn(),
		updateEditorBorderColor: vi.fn(),
		status: { reattach: vi.fn() },
	});
	mode.extensionUI = new InteractiveExtensionUI({
		ui: mode.ui,
		editorContainer: mode.editorContainer,
		editor: () => mode.editor,
		disposeActiveSelector: () => mode.disposeActiveSelector(),
	} as unknown as ExtensionUIHost);
	const open = (signal?: AbortSignal) => {
		let finish!: (value: string | undefined) => void;
		const component: Component & { dispose(): void } = { render: () => [], invalidate() {}, dispose: vi.fn() };
		const promise: Promise<string | undefined> = mode.extensionUI.showDialog((done: typeof finish) => {
			finish = done;
			return component;
		}, signal);
		return { finish: (value?: string) => finish(value), component, promise };
	};
	return { mode, open, editor };
}

beforeAll(() => initTheme("dark", false));
describe("independent extension dialog lifetimes", () => {
	it("restores the previous pending dialog after closing the top one", async () => {
		const { mode, open, editor } = fixture();
		const first = open();
		const second = open();
		expect(mode.editorContainer.children).toEqual([second.component]);
		second.finish("two");
		expect(await second.promise).toBe("two");
		expect(mode.editorContainer.children).toEqual([first.component]);
		first.finish("one");
		expect(await first.promise).toBe("one");
		expect(mode.editorContainer.children).toEqual([editor]);
	});
	it("cancels a hidden dialog without changing focus or settling its sibling", async () => {
		const { mode, open } = fixture();
		const controller = new AbortController();
		const first = open(controller.signal);
		const second = open();
		mode.ui.setFocus.mockClear();
		controller.abort();
		expect(await first.promise).toBeUndefined();
		expect(mode.editorContainer.children).toEqual([second.component]);
		expect(mode.ui.setFocus).not.toHaveBeenCalled();
		first.finish("late");
		expect(first.component.dispose).toHaveBeenCalledTimes(1);
		second.finish();
		await second.promise;
	});
	it("keeps an open dialog visible when the base editor is replaced", async () => {
		const { mode, open } = fixture();
		const dialog = open();
		mode.setCustomEditorComponent(undefined);
		expect(mode.editorContainer.children).toEqual([dialog.component]);
		dialog.finish();
		await dialog.promise;
		expect(mode.editorContainer.children).toEqual([mode.defaultEditor]);
	});
	it("restores an open dialog, not the editor, when a selector shown over it closes", async () => {
		const { mode, open, editor } = fixture();
		const dialog = open();
		const selector: Component = { render: () => [], invalidate() {} };
		let close!: () => void;
		mode.showSelector((done: () => void) => {
			close = done;
			return { component: selector, focus: selector };
		});
		expect(mode.editorContainer.children).toEqual([selector]);
		close();
		expect(mode.editorContainer.children).toEqual([dialog.component]);
		expect(mode.ui.setFocus).toHaveBeenLastCalledWith(dialog.component);
		dialog.finish();
		await dialog.promise;
		expect(mode.editorContainer.children).toEqual([editor]);
	});
	it("settles every pending dialog on UI cancellation, ignoring late answers", async () => {
		const { mode, open } = fixture();
		const first = open();
		const second = open();
		for (const dialog of [...mode.extensionUI.dialogs]) dialog.cancel();
		expect(await Promise.all([first.promise, second.promise])).toEqual([undefined, undefined]);
		first.finish("late");
		second.finish("late");
		expect(mode.extensionUI.dialogs).toEqual([]);
	});
});
