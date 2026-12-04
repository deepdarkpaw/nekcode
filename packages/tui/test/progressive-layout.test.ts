import assert from "node:assert";
import { describe, it } from "node:test";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { type Component, Container } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

/** Text that wraps at the width it is laid out at; records each width it rendered at. */
class Paragraph implements Component {
	readonly widths: number[] = [];
	private readonly text: string;
	constructor(text: string) {
		this.text = text;
	}
	render(width: number): string[] {
		this.widths.push(width);
		const lines: string[] = [];
		for (let start = 0; start < this.text.length; start += width) lines.push(this.text.slice(start, start + width));
		return lines;
	}
	invalidate(): void {}
}

/** Paragraphs of 40 letters each: A..., B..., and so on. */
function paragraphs(count: number): Paragraph[] {
	return Array.from({ length: count }, (_, index) => new Paragraph(String.fromCharCode(65 + (index % 26)).repeat(40)));
}

function containerOf(components: Component[]): Container {
	const container = new Container();
	for (const component of components) container.addChild(component);
	return container;
}

/** No time for children outside the window, beyond the one each frame renders to make progress. */
const NO_TIME = 0;

describe("Container.renderProgressive", () => {
	it("lays out the window at the new width first and the other children in later frames", () => {
		const items = paragraphs(10);
		const chat = containerOf(items);
		const document = containerOf([new Text("header", 0, 0), chat]);
		assert.strictEqual(document.render(20).length, 21);

		// The last 6 rows at width 10: the last two paragraphs (4 rows each), plus the next child in turn.
		const first = document.renderProgressive(10, { top: "end", rows: 6 }, { deadline: NO_TIME, stamp: 1 });
		assert.strictEqual(first.pending, true);
		assert.deepStrictEqual(
			items.map((item) => item.widths.at(-1)),
			[10, 20, 20, 20, 20, 20, 20, 20, 10, 10],
		);
		assert.deepStrictEqual(first.lines.slice(-8), [
			...Array(4).fill("I".repeat(10)),
			...Array(4).fill("J".repeat(10)),
		]);

		const rest = document.renderProgressive(10, { top: "end", rows: 6 }, { deadline: Infinity, stamp: 2 });
		assert.strictEqual(rest.pending, false);
		assert.deepStrictEqual(rest.lines, document.render(10));
	});

	it("reports the rows added above the window's top row", () => {
		const items = paragraphs(10);
		const chat = containerOf(items);
		chat.render(20);
		// Paragraph 5 holds rows 10-11 at width 20. At width 10, paragraph 0 (the next in turn) grows by 2 rows.
		const first = chat.renderProgressive(10, { top: 10, rows: 4 }, { deadline: NO_TIME, stamp: 1 });
		assert.strictEqual(first.shift, 2);
		assert.deepStrictEqual(first.lines.slice(12, 16), Array(4).fill("F".repeat(10)));
		// The window moved with the shift; paragraphs 1-4 grow by 2 rows each.
		const rest = chat.renderProgressive(10, { top: 12, rows: 4 }, { deadline: Infinity, stamp: 2 });
		assert.strictEqual(rest.shift, 8);
		assert.strictEqual(rest.pending, false);
		assert.deepStrictEqual(rest.lines.slice(20, 24), Array(4).fill("F".repeat(10)));
	});

	it("renders every child once a frame has time, so a sweep ends", () => {
		const items = paragraphs(5);
		const chat = containerOf(items);
		chat.render(20);
		let stamp = 0;
		let result = chat.renderProgressive(10, { top: "end", rows: 1 }, { deadline: NO_TIME, stamp: ++stamp });
		const frames = [result.pending];
		while (result.pending && stamp < 10) {
			result = chat.renderProgressive(10, { top: "end", rows: 1 }, { deadline: NO_TIME, stamp: ++stamp });
			frames.push(result.pending);
		}
		// The window's paragraph, and one more in each frame: five paragraphs take four frames.
		assert.deepStrictEqual(frames, [true, true, true, false]);
		assert.deepStrictEqual(
			items.map((item) => item.widths.at(-1)),
			[10, 10, 10, 10, 10],
		);
	});
});

describe("fullscreen progressive layout", () => {
	function setup(options: { copied?: string[] } = {}) {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				options.copied?.push(text);
				return true;
			},
		});
		tui.progressiveLayoutMs = 0.001;
		const items = paragraphs(30);
		const transcript = new ScrollView(containerOf(items), { follow: "end", primary: true });
		tui.setLayoutRoot(transcript);
		return { terminal, tui, items, transcript };
	}

	it("lays out the rows on screen first after a width change and keeps them in place", async () => {
		const { terminal, tui, items, transcript } = setup();
		tui.start();
		await terminal.waitForRender();
		transcript.scrollTo(20);
		tui.renderNow();
		assert.deepStrictEqual(await terminal.flushAndGetViewport(), [
			..."KKLLMM".split("").map((letter) => letter.repeat(20)),
		]);

		terminal.resize(10, 6);
		tui.renderNow();
		const screen = [..."KKKKLL".split("").map((letter) => letter.repeat(10))];
		assert.deepStrictEqual(await terminal.flushAndGetViewport(), screen);
		assert.strictEqual(items[20]!.widths.at(-1), 20);

		for (let frame = 0; frame < 40; frame++) {
			tui.renderNow();
			assert.deepStrictEqual(await terminal.flushAndGetViewport(), screen, `frame ${frame}`);
		}
		assert.ok(items.every((item) => item.widths.at(-1) === 10));
		assert.strictEqual(transcript.scrollTop, 40);
		tui.stop();
	});

	it("follows the end while laying out the rest", async () => {
		const { terminal, tui, items, transcript } = setup();
		tui.start();
		await terminal.waitForRender();
		terminal.resize(10, 6);
		tui.renderNow();
		assert.deepStrictEqual(await terminal.flushAndGetViewport(), [
			..."CCDDDD".split("").map((letter) => letter.repeat(10)),
		]);
		for (let frame = 0; frame < 40; frame++) tui.renderNow();
		assert.ok(items.every((item) => item.widths.at(-1) === 10));
		assert.strictEqual(transcript.isFollowingEnd, true);
		assert.strictEqual(transcript.scrollTop, 120 - 6);
		tui.stop();
	});

	it("keeps a selection on screen on its text, and clears one reaching off screen", async () => {
		const copied: string[] = [];
		const { terminal, tui, transcript } = setup({ copied });
		tui.start();
		await terminal.waitForRender();
		transcript.scrollTo(20);
		tui.renderNow();
		// Select rows 1-2 of the screen: paragraph 10 (K) at width 20.
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;6;2M");
		terminal.sendInput("\x1b[<0;6;2m");
		await terminal.waitForRender();
		assert.deepStrictEqual(copied, [`${"K".repeat(20)}\n${"K".repeat(6)}`]);

		terminal.resize(10, 6);
		for (let frame = 0; frame < 40; frame++) tui.renderNow();
		assert.strictEqual(tui.hasActiveSelection(), true);
		await tui.copyActiveSelectionToClipboard();
		assert.match(copied.at(-1)!, /^K+\nK+$/);

		// Scrolled so that the selection starts above the screen, a layout change there clears it.
		transcript.scrollBy(1);
		tui.renderNow();
		terminal.resize(20, 6);
		tui.renderNow();
		assert.strictEqual(tui.hasActiveSelection(), false);
		tui.stop();
	});

	it("lays out everything in every frame by default", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const items = paragraphs(30);
		tui.setLayoutRoot(new ScrollView(containerOf(items), { follow: "end", primary: true }));
		tui.start();
		await terminal.waitForRender();
		terminal.resize(10, 6);
		tui.renderNow();
		assert.ok(items.every((item) => item.widths.at(-1) === 10));
		tui.stop();
	});
});
