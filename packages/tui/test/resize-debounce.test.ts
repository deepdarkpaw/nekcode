import assert from "node:assert";
import { describe, it } from "node:test";
import type { Component } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

/** Fills each row with its label; records the widths it is laid out at. */
class Rows implements Component {
	readonly widths: number[] = [];
	private readonly count: number;
	constructor(count: number) {
		this.count = count;
	}
	render(width: number): string[] {
		this.widths.push(width);
		return Array.from({ length: this.count }, (_, index) => `row ${index} `.repeat(20).slice(0, width));
	}
	invalidate(): void {}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("resize debounce", () => {
	it("lays out every resize at once by default", async () => {
		const terminal = new VirtualTerminal(40, 5);
		const tui = new TuiAltScreen(terminal);
		const rows = new Rows(5);
		tui.addChild(rows);
		tui.start();
		await terminal.waitForRender();
		for (const columns of [38, 36, 34]) {
			terminal.resize(columns, 5);
			await terminal.waitForRender();
		}
		assert.deepStrictEqual([...new Set(rows.widths)], [40, 38, 36, 34]);
		tui.stop();
	});

	it("fullscreen: lays out the first resize, shows stand-ins during the burst, then lays out once", async () => {
		const terminal = new VirtualTerminal(40, 5);
		const tui = new TuiAltScreen(terminal);
		tui.resizeDebounceMs = 60;
		const rows = new Rows(5);
		tui.addChild(rows);
		tui.start();
		await terminal.waitForRender();

		terminal.resize(38, 5);
		await terminal.waitForRender();
		assert.strictEqual(rows.widths.at(-1), 38);
		const laidOut = rows.widths.length;

		// Within the burst: the last frame cropped to the new width, no layout.
		const writes: string[] = [];
		const write = terminal.write.bind(terminal);
		terminal.write = (data: string) => {
			writes.push(data);
			write(data);
		};
		for (const columns of [30, 24, 20]) {
			terminal.resize(columns, 5);
			await terminal.waitForRender();
		}
		assert.strictEqual(rows.widths.length, laidOut);
		assert.strictEqual(writes.length, 3);
		const standIn = writes.at(-1) ?? "";
		for (let index = 0; index < 5; index++) {
			assert.ok(standIn.includes(`${`row ${index} `.repeat(20).slice(0, 20)}\x1b[0m`), `row ${index} is cropped`);
		}
		assert.ok(!standIn.includes("row 4 row 4 row 4 row"));
		const fullRedraws = tui.fullRedraws;

		await sleep(80);
		await terminal.waitForRender();
		assert.deepStrictEqual(rows.widths.slice(laidOut), [20]);
		assert.strictEqual(tui.fullRedraws, fullRedraws + 1);
		tui.stop();
	});

	it("fullscreen: a long burst still lays out within the max wait", async () => {
		const terminal = new VirtualTerminal(80, 5);
		const tui = new TuiAltScreen(terminal);
		tui.resizeDebounceMs = 100;
		const rows = new Rows(5);
		tui.addChild(rows);
		tui.start();
		await terminal.waitForRender();
		terminal.resize(79, 5);
		await terminal.waitForRender();
		const laidOut = rows.widths.length;
		for (let columns = 78; columns > 50; columns--) {
			terminal.resize(columns, 5);
			await sleep(30);
		}
		// About 840 ms of resizes 30 ms apart: the 500 ms max wait lays out in between.
		assert.ok(rows.widths.length > laidOut, "a relayout happened during the burst");
		tui.stop();
	});

	it("regular: skips frames during the burst and lays out once after", async () => {
		const terminal = new VirtualTerminal(40, 5);
		const tui = new TuiMainScreen(terminal);
		tui.resizeDebounceMs = 60;
		const rows = new Rows(3);
		tui.addChild(rows);
		tui.start();
		await terminal.waitForRender();
		terminal.resize(38, 5);
		await terminal.waitForRender();
		const laidOut = rows.widths.length;

		const writes: string[] = [];
		const write = terminal.write.bind(terminal);
		terminal.write = (data: string) => {
			writes.push(data);
			write(data);
		};
		for (const columns of [30, 24]) {
			terminal.resize(columns, 5);
			tui.requestRender();
			await terminal.waitForRender();
		}
		assert.strictEqual(rows.widths.length, laidOut);
		assert.strictEqual(writes.length, 0);

		await sleep(80);
		await terminal.waitForRender();
		assert.deepStrictEqual(rows.widths.slice(laidOut), [24]);
		assert.ok(writes.length > 0);
		tui.stop();
	});

	it("height-only resizes are not deferred", async () => {
		const terminal = new VirtualTerminal(40, 5);
		const tui = new TuiAltScreen(terminal);
		tui.resizeDebounceMs = 60;
		const rows = new Rows(8);
		tui.addChild(rows);
		tui.start();
		await terminal.waitForRender();
		terminal.resize(40, 6);
		await terminal.waitForRender();
		terminal.resize(40, 7);
		await terminal.waitForRender();
		assert.strictEqual(terminal.getViewport().length, 7);
		assert.strictEqual(terminal.getViewport()[6]?.trimEnd(), "row 7 row 7 row 7 row 7 row 7 row 7 row");
		tui.stop();
	});
});
