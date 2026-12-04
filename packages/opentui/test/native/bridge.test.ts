import { afterEach, describe, expect, test } from "bun:test";
import { type Component, CURSOR_MARKER, type Focusable, Text } from "@earendil-works/pi-tui";
import { ScrollBoxRenderable } from "@opentui/core";
import { ComponentHostRenderable } from "../../src/bridge/component-host.ts";
import {
	keyToSequence,
	matchesKeybinding,
	PASTE_END,
	PASTE_START,
	pasteToSequence,
	RawInputRouter,
	runRawInputListeners,
} from "../../src/bridge/input.ts";
import { createTestUi, settle, type TestUi } from "./helpers.ts";

/** A component that records its inputs, render widths, and invalidations. */
class ProbeComponent implements Component, Focusable {
	focused = false;
	label = "probe";
	readonly inputs: string[] = [];
	readonly widths: number[] = [];
	invalidations = 0;

	render(width: number): string[] {
		this.widths.push(width);
		const cursor = this.focused ? CURSOR_MARKER : "";
		return [`\x1b[1m${this.label}\x1b[22m w=${width}${cursor}`, `inputs=${this.inputs.length}`];
	}

	handleInput(data: string): void {
		this.inputs.push(data);
	}

	invalidate(): void {
		this.invalidations++;
	}
}

/** Returns `lines` (with the label in place of their first word once one is set) and counts renders. */
class LinesProbe implements Component {
	lines: string[];
	label: string | undefined;
	renders = 0;
	/** The width of each render. */
	readonly widths: number[] = [];
	private shown: string[] = [];

	constructor(lines: string[]) {
		this.lines = lines;
	}

	render(width: number): string[] {
		this.renders++;
		this.widths.push(width);
		if (this.label === undefined) return this.lines;
		const label = this.label;
		const lines = this.lines.map((line, index) => (index === 0 ? line.replace(/^\S+/, label) : line));
		if (lines.length === this.shown.length && lines.every((line, index) => line === this.shown[index])) {
			return this.shown;
		}
		this.shown = lines;
		return lines;
	}

	invalidate(): void {}
}

let ui: TestUi | undefined;

afterEach(() => {
	ui?.dispose();
	ui = undefined;
});

function host(testUi: TestUi, component: Component): ComponentHostRenderable {
	const renderable = new ComponentHostRenderable(testUi.renderer, { component, tui: testUi.tui });
	testUi.root.add(renderable);
	return renderable;
}

describe("raw input helpers", () => {
	test("keyToSequence prefers the raw sequence", () => {
		expect(keyToSequence({ raw: "\x1b[A", sequence: "up" })).toBe("\x1b[A");
		expect(keyToSequence({ raw: "", sequence: "a" })).toBe("a");
	});

	test("pasteToSequence wraps text in bracketed paste markers", () => {
		const bytes = new TextEncoder().encode("multi\nline");
		expect(pasteToSequence({ bytes })).toBe(`${PASTE_START}multi\nline${PASTE_END}`);
	});

	test("listeners consume or replace input in order", () => {
		const seen: string[] = [];
		const result = runRawInputListeners(
			[
				(data) => {
					seen.push(data);
					return { data: data.toUpperCase() };
				},
				(data) => {
					seen.push(data);
					return undefined;
				},
			],
			"x",
		);
		expect(result).toEqual({ consumed: false, data: "X" });
		expect(seen).toEqual(["x", "X"]);
		expect(runRawInputListeners([() => ({ consume: true })], "y")).toEqual({ consumed: true, data: "y" });
		expect(runRawInputListeners([() => ({ data: "" })], "z").consumed).toBe(true);
	});

	test("matchesKeybinding uses the configurable bindings", async () => {
		ui = await createTestUi();
		expect(matchesKeybinding(ui.keybindings, { raw: "\x1b", sequence: "\x1b" }, "app.interrupt")).toBe(true);
		expect(matchesKeybinding(ui.keybindings, { raw: "\r", sequence: "\r" }, "tui.input.submit")).toBe(true);
		expect(matchesKeybinding(ui.keybindings, { raw: "\r", sequence: "\r" }, "app.interrupt")).toBe(false);
		ui.keybindings.setUserBindings({ "app.interrupt": "ctrl+g" });
		expect(matchesKeybinding(ui.keybindings, { raw: "\x1b", sequence: "\x1b" }, "app.interrupt")).toBe(false);
		expect(matchesKeybinding(ui.keybindings, { raw: "\x07", sequence: "\x07" }, "app.interrupt")).toBe(true);
	});

	test("RawInputRouter consumes and rewrites input before key dispatch", async () => {
		ui = await createTestUi();
		const router = new RawInputRouter(ui.renderer);
		router.attach();
		const keys: string[] = [];
		ui.renderer.keyInput.on("keypress", (key) => keys.push(key.name));
		const remove = router.add((data) =>
			data === "a" ? { consume: true } : data === "b" ? { data: "c" } : undefined,
		);
		ui.mockInput.pressKey("a");
		ui.mockInput.pressKey("b");
		ui.mockInput.pressKey("d");
		await settle(ui);
		expect(keys).toEqual(["c", "d"]);
		remove();
		ui.mockInput.pressKey("a");
		await settle(ui);
		expect(keys).toEqual(["c", "d", "a"]);
		router.detach();
	});
});

describe("ComponentHostRenderable", () => {
	test("renders component lines as styled text at the layout width", async () => {
		ui = await createTestUi({ width: 40 });
		const component = new ProbeComponent();
		const renderable = host(ui, component);
		const frame = await settle(ui);
		expect(frame).toContain("probe w=40");
		expect(frame).toContain("inputs=0");
		expect(renderable.plainText).toBe("probe w=40\ninputs=0");
		expect(renderable.height).toBe(2);
	});

	test("re-renders on width changes and on tui.requestRender", async () => {
		ui = await createTestUi({ width: 40 });
		const component = new ProbeComponent();
		host(ui, component);
		await settle(ui);
		ui.resize(30, 20);
		expect(await settle(ui)).toContain("probe w=30");
		component.label = "changed";
		ui.tui.requestRender();
		expect(await settle(ui)).toContain("changed w=30");
	});

	test("requestOwnRender re-renders only that host, without a facade render request", async () => {
		ui = await createTestUi({ width: 40 });
		const status = new LinesProbe(["status 1"]);
		const block = new LinesProbe(["block"]);
		const statusHost = host(ui, status);
		host(ui, block);
		await settle(ui);
		const generation = ui.tui.renderGeneration;
		const blockRenders = block.renders;
		status.lines = ["tick 2"];
		statusHost.requestOwnRender();
		expect(await settle(ui)).toContain("tick 2");
		expect(ui.tui.renderGeneration).toBe(generation);
		expect(block.renders).toBe(blockRenders);
	});

	test("tui.invalidate() invalidates hosted components", async () => {
		ui = await createTestUi();
		const component = new ProbeComponent();
		host(ui, component);
		await settle(ui);
		const before = component.invalidations;
		ui.tui.invalidate();
		await settle(ui);
		expect(component.invalidations).toBe(before + 1);
	});

	test("forwards keys and pastes to handleInput while focused", async () => {
		ui = await createTestUi();
		const component = new ProbeComponent();
		const renderable = host(ui, component);
		renderable.focus();
		expect(component.focused).toBe(true);
		expect(ui.tui.getFocusedComponent()).toBe(component);
		ui.mockInput.pressKey("x");
		ui.mockInput.pressArrow("up");
		await ui.mockInput.pasteBracketedText("pasted");
		const frame = await settle(ui);
		expect(component.inputs).toEqual(["x", "\x1b[A", `${PASTE_START}pasted${PASTE_END}`]);
		expect(frame).toContain("inputs=3");
		expect(renderable.cursor).toEqual({ row: 0, col: "probe w=60".length });
		renderable.blur();
		expect(component.focused).toBe(false);
	});

	test("disposes the component when destroyed", async () => {
		ui = await createTestUi();
		let disposed = false;
		const component = Object.assign(new Text("bye", 0, 0), {
			dispose: () => {
				disposed = true;
			},
		});
		const renderable = host(ui, component);
		await settle(ui);
		renderable.destroyRecursively();
		expect(disposed).toBe(true);
	});

	test("compares lines by content, as they were when shown", async () => {
		ui = await createTestUi({ width: 40 });
		const component = new LinesProbe(["one", "two"]);
		const renderable = host(ui, component);
		await settle(ui);
		const version = renderable.version;
		// A new array with the same lines is no change.
		component.lines = ["one", "two"];
		ui.tui.requestRender();
		await settle(ui);
		expect(renderable.version).toBe(version);
		// The shown array changed in place, then returned as a new array: still a change.
		const shown = component.lines;
		shown[1] = "three";
		component.lines = [...shown];
		ui.tui.requestRender();
		expect(await settle(ui)).toContain("three");
		expect(renderable.version).toBe(version + 1);
	});

	/** 30 two-line blocks in a 10-row transcript view; blocks 0-4 are on screen. */
	async function transcript(
		deferredRenderLimitMs: number,
		options: { catchUpBudgetMs?: number; followEnd?: boolean } = {},
	) {
		ui = await createTestUi({
			width: 40,
			height: 10,
			deferredRenderLimitMs,
			...(options.catchUpBudgetMs === undefined ? {} : { catchUpBudgetMs: options.catchUpBudgetMs }),
		});
		const scrollBox = new ScrollBoxRenderable(ui.renderer, {
			flexGrow: 1,
			scrollY: true,
			viewportCulling: true,
			contentOptions: { flexDirection: "column" },
			...(options.followEnd ? { stickyScroll: true, stickyStart: "bottom" as const } : {}),
		});
		ui.root.add(scrollBox);
		const components = Array.from({ length: 30 }, (_, index) => new LinesProbe([`block ${index}`, ""]));
		const hosts = components.map((component) => {
			const renderable = new ComponentHostRenderable(ui!.renderer, { component, tui: ui!.tui });
			scrollBox.add(renderable);
			return renderable;
		});
		await settle(ui);
		const renders = components.map((component) => component.renders);
		const rerendered = () =>
			components.flatMap((component, index) => (component.renders > renders[index]! ? [index] : []));
		return { ui, scrollBox, components, hosts, rerendered };
	}

	test("hosts scrolled out of view leave render requests until they are drawn or read", async () => {
		const { ui, scrollBox, components, hosts, rerendered } = await transcript(60_000);
		for (const component of components) component.label = "tick";
		ui.tui.requestRender();
		await settle(ui);
		expect(rerendered()).toEqual([0, 1, 2, 3, 4]);

		// Reading an off-screen host renders it first.
		expect(hosts[20]!.renderedLines[0]).toBe("tick 20");
		expect(hosts[20]!.plainText).toBe("tick 20\n");

		// Scrolled into view: the stale host catches up on the next frame.
		scrollBox.scrollTo(hosts[25]!.y - scrollBox.content.y);
		const frame = await settle(ui);
		expect(frame).toContain("tick 25");
		expect(frame).not.toContain("block 25");
		expect(rerendered()).toContain(29);
	});

	test("hosts out of view catch up on render requests within the limit", async () => {
		const { ui, components, hosts, rerendered } = await transcript(50);
		const height = hosts[20]!.height;
		components[20]!.lines = ["block 20", "", "", ""];
		ui.tui.requestRender();
		await settle(ui);
		expect(rerendered()).toEqual([0, 1, 2, 3, 4]);
		await new Promise((resolve) => setTimeout(resolve, 80));
		await settle(ui);
		expect(rerendered()).toHaveLength(30);
		expect(hosts[20]!.height).toBe(height + 2);
	});

	test("after a width change, hosts near the screen lay out at once and the others over the next frames", async () => {
		const { ui, components, hosts, rerendered } = await transcript(60_000, { catchUpBudgetMs: 0 });
		ui.resize(30, 10);
		await settle(ui);
		// Blocks 0-9 are within a screen of it; of the others, one per frame.
		const first = rerendered();
		expect(first.slice(0, 10)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
		expect(first.length).toBeLessThan(14);
		for (let frame = 0; frame < 40 && rerendered().length < 30; frame++) await ui.renderOnce();
		expect(rerendered()).toHaveLength(30);
		const width = Math.floor(hosts[0]!.width);
		expect(components.every((component) => component.widths.at(-1) === width)).toBe(true);
	});

	test("above a view that follows its end, hosts lay out at a new width over the next frames", async () => {
		const { ui, rerendered } = await transcript(60_000, { catchUpBudgetMs: 0, followEnd: true });
		ui.resize(30, 10);
		await settle(ui);
		// Blocks 25-29 are on screen and 20-24 a screen above it; of the others, one per frame.
		const first = rerendered();
		expect(first.slice(-10)).toEqual([20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
		expect(first.length).toBeLessThan(14);
		for (let frame = 0; frame < 40 && rerendered().length < 30; frame++) await ui.renderOnce();
		expect(rerendered()).toHaveLength(30);
	});

	test("above a view that does not follow its end, hosts lay out at a new width at once", async () => {
		const { ui, scrollBox, hosts, rerendered } = await transcript(60_000, { catchUpBudgetMs: 0 });
		scrollBox.scrollTo(hosts[25]!.y - scrollBox.content.y);
		await settle(ui);
		ui.resize(30, 10);
		await settle(ui);
		// Rows added above the screen would move it: blocks 0-24 lay out with it.
		expect(rerendered()).toEqual(Array.from({ length: 30 }, (_, index) => index));
	});

	test("during a burst of resizes hosts keep their lines and lay out once it settles", async () => {
		const { ui, components, hosts } = await transcript(60_000);
		const widths = () => new Set(components.flatMap((component) => component.widths));
		ui.resize(39, 10);
		await settle(ui);
		// The first resize in a while lays out at once.
		expect(widths().size).toBe(2);
		for (const width of [36, 33, 30]) {
			ui.resize(width, 10);
			await settle(ui);
		}
		expect(widths().size).toBe(2);
		await new Promise((resolve) => setTimeout(resolve, 150));
		await settle(ui);
		for (let frame = 0; frame < 10; frame++) await ui.renderOnce();
		const width = Math.floor(hosts[0]!.width);
		expect(widths().size).toBe(3);
		expect(components.every((component) => component.widths.at(-1) === width)).toBe(true);
	});

	test("hidden hosts render again once shown", async () => {
		ui = await createTestUi({ width: 40 });
		const component = new LinesProbe(["visible"]);
		const renderable = host(ui, component);
		await settle(ui);
		renderable.visible = false;
		await settle(ui);
		const renders = component.renders;
		component.label = "updated";
		ui.tui.requestRender();
		await settle(ui);
		expect(component.renders).toBe(renders);
		renderable.visible = true;
		expect(await settle(ui)).toContain("updated");
	});
});

describe("FacadeTui", () => {
	test("reports the renderer size and collects input listeners", async () => {
		ui = await createTestUi({ width: 50, height: 12 });
		expect(ui.tui.terminal.columns).toBe(50);
		expect(ui.tui.terminal.rows).toBe(12);
		const remove = ui.tui.addInputListener((data) => (data === "q" ? { consume: true } : undefined));
		expect(ui.tui.dispatchInput("q").consumed).toBe(true);
		expect(ui.tui.dispatchInput("w")).toEqual({ consumed: false, data: "w" });
		remove();
		expect(ui.tui.inputListenerCount).toBe(0);
	});

	test("render requests bump the render generation", async () => {
		ui = await createTestUi();
		const before = ui.tui.renderGeneration;
		ui.tui.requestRender();
		await settle(ui);
		expect(ui.tui.renderGeneration).toBeGreaterThan(before);
	});
});
