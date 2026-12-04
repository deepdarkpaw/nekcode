import { type Component, Container, Spacer, Text } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import {
	addTerminalInputListener,
	adoptExtensionEditor,
	cancelPendingDialogs,
	clearTerminalInputListeners,
	createExtensionWidgetSlots,
	MAX_WIDGET_LINES,
	openPendingDialog,
	type PendingDialogStack,
	rebindTerminalInputListeners,
	renderExtensionWidgets,
	replaceFooter,
	replaceHeader,
	setExtensionWidget,
	type TerminalInputSubscription,
} from "../src/modes/shared/extension-ui.ts";

beforeAll(() => initTheme("dark", false));

function component() {
	return { render: (): string[] => [], invalidate() {}, dispose: vi.fn<() => void>() };
}

describe("pending extension dialogs (shared)", () => {
	function open(stack: PendingDialogStack, shown: Component[], signal?: AbortSignal) {
		let finish!: (value: string | undefined) => void;
		const dialog = component();
		const promise = openPendingDialog<string>(
			stack,
			(done) => {
				finish = done;
				return dialog;
			},
			() => shown.push(stack.at(-1)?.component ?? editor),
			signal,
		);
		return { dialog, promise, finish: (value?: string) => finish(value) };
	}
	const editor = component();

	it("cancelling a hidden dialog neither re-shows nor settles the visible one", async () => {
		const stack: PendingDialogStack = [];
		const shown: Component[] = [];
		const controller = new AbortController();
		const first = open(stack, shown, controller.signal);
		const second = open(stack, shown);
		expect(shown).toEqual([first.dialog, second.dialog]);
		controller.abort();
		expect(await first.promise).toBeUndefined();
		expect(shown).toEqual([first.dialog, second.dialog]);
		expect(stack.map((entry) => entry.component)).toEqual([second.dialog]);
		first.finish("late");
		expect(first.dialog.dispose).toHaveBeenCalledTimes(1);
		second.finish("two");
		expect(await second.promise).toBe("two");
		expect(shown.at(-1)).toBe(editor);
	});

	it("resolves undefined for an already aborted signal without showing anything", async () => {
		const stack: PendingDialogStack = [];
		const shown: Component[] = [];
		const controller = new AbortController();
		controller.abort();
		expect(await open(stack, shown, controller.signal).promise).toBeUndefined();
		expect(shown).toEqual([]);
	});

	it("cancels every pending dialog and ignores late answers", async () => {
		const stack: PendingDialogStack = [];
		const shown: Component[] = [];
		const first = open(stack, shown);
		const second = open(stack, shown);
		cancelPendingDialogs(stack);
		expect(await Promise.all([first.promise, second.promise])).toEqual([undefined, undefined]);
		first.finish("late");
		expect(stack).toEqual([]);
	});
});

describe("extension widgets (shared)", () => {
	it("places widgets above or below the editor with the spacer rules", () => {
		const slots = createExtensionWidgetSlots();
		const above = new Container();
		const below = new Container();
		renderExtensionWidgets(slots, above, below);
		expect(above.children).toHaveLength(1);
		expect(above.children[0]).toBeInstanceOf(Spacer);
		expect(below.children).toEqual([]);

		const custom = component();
		setExtensionWidget(slots, "top", ["one"], undefined, undefined);
		setExtensionWidget(slots, "bottom", () => custom, "belowEditor", undefined);
		renderExtensionWidgets(slots, above, below);
		expect(above.children[0]).toBeInstanceOf(Spacer);
		expect(above.children).toHaveLength(2);
		expect(below.children).toEqual([custom]);

		// A key moves between placements and the old component is disposed.
		setExtensionWidget(slots, "bottom", ["moved"], "aboveEditor", undefined);
		expect(custom.dispose).toHaveBeenCalledOnce();
		expect(slots.below.size).toBe(0);
		expect([...slots.above.keys()]).toEqual(["top", "bottom"]);
	});

	it("truncates string widgets", () => {
		const slots = createExtensionWidgetSlots();
		setExtensionWidget(
			slots,
			"long",
			Array.from({ length: MAX_WIDGET_LINES + 3 }, (_, index) => `line ${index}`),
			undefined,
			undefined,
		);
		const widget = slots.above.get("long") as Container;
		expect(widget.children).toHaveLength(MAX_WIDGET_LINES + 1);
	});
});

describe("custom header and footer (shared)", () => {
	it("replaces the header in place and restores the built-in one", () => {
		const builtIn = { ...component(), setExpanded: vi.fn() };
		const container = new Container();
		const other = new Text("other", 0, 0);
		container.addChild(builtIn);
		container.addChild(other);
		const custom = component();
		let current = replaceHeader(container, builtIn, undefined, custom, true);
		expect(container.children).toEqual([custom, other]);
		current = replaceHeader(container, builtIn, current, undefined, true);
		expect(current).toBeUndefined();
		expect(custom.dispose).toHaveBeenCalledOnce();
		expect(container.children).toEqual([builtIn, other]);
		expect(builtIn.setExpanded).toHaveBeenCalledWith(true);
	});

	it("swaps the footer and restores the built-in one", () => {
		const builtIn = component();
		const container = new Container();
		container.addChild(builtIn);
		const custom = component();
		const current = replaceFooter(container, builtIn, undefined, custom);
		expect(container.children).toEqual([custom]);
		replaceFooter(container, builtIn, current, undefined);
		expect(custom.dispose).toHaveBeenCalledOnce();
		expect(container.children).toEqual([builtIn]);
	});
});

describe("extension terminal input listeners (shared)", () => {
	it("moves listeners to a new TUI and detaches them on clear", () => {
		const subscriptions = new Set<TerminalInputSubscription>();
		const oldTui = new Set<unknown>();
		const newTui = new Set<unknown>();
		const attachTo = (tui: Set<unknown>) => (handler: unknown) => {
			tui.add(handler);
			return () => tui.delete(handler);
		};
		const handler = () => undefined;
		const release = addTerminalInputListener(subscriptions, attachTo(oldTui), handler);
		rebindTerminalInputListeners(subscriptions, attachTo(newTui));
		expect([...oldTui]).toEqual([]);
		expect([...newTui]).toEqual([handler]);
		release();
		expect([...newTui]).toEqual([]);
		addTerminalInputListener(subscriptions, attachTo(newTui), handler);
		clearTerminalInputListeners(subscriptions);
		expect([...newTui]).toEqual([]);
		expect(subscriptions.size).toBe(0);
	});
});

describe("custom editor adoption (shared)", () => {
	function defaultEditor() {
		return {
			onSubmit: vi.fn(),
			onChange: vi.fn(),
			onEscape: vi.fn(),
			onCtrlD: vi.fn(),
			onPasteImage: vi.fn(),
			onExtensionShortcut: vi.fn(() => true),
			actionHandlers: new Map([["app.clear", vi.fn()]]),
			borderColor: (text: string) => text,
			getPaddingX: () => 2,
			getAutocompleteMaxVisible: () => 7,
		};
	}

	it("gives a CustomEditor the app keys unless it set its own", () => {
		const base = defaultEditor();
		const ownEscape = vi.fn();
		const editor = {
			setText: vi.fn(),
			setPaddingX: vi.fn(),
			setAutocompleteMaxVisible: vi.fn(),
			onEscape: ownEscape,
			actionHandlers: new Map(),
		} as unknown as Parameters<typeof adoptExtensionEditor>[0] & Record<string, unknown>;
		adoptExtensionEditor(editor, base as never, "kept", undefined);
		expect(editor.setText).toHaveBeenCalledWith("kept");
		expect(editor.onSubmit).toBe(base.onSubmit);
		expect(editor.setPaddingX).toHaveBeenCalledWith(2);
		expect(editor.setAutocompleteMaxVisible).toHaveBeenCalledWith(7);
		expect(editor.onEscape).toBe(ownEscape);
		(editor.onCtrlD as () => void)();
		expect(base.onCtrlD).toHaveBeenCalledOnce();
		expect((editor.actionHandlers as Map<string, unknown>).get("app.clear")).toBe(
			base.actionHandlers.get("app.clear"),
		);
	});

	it("leaves app keys off editors that do not extend CustomEditor", () => {
		const editor = { setText: vi.fn() } as unknown as Parameters<typeof adoptExtensionEditor>[0] &
			Record<string, unknown>;
		adoptExtensionEditor(editor, defaultEditor() as never, "", undefined);
		expect(editor.onEscape).toBeUndefined();
	});
});
