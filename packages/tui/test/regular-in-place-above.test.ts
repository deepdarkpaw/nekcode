import assert from "node:assert";
import { describe, it } from "node:test";
import type { Component } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class Lines implements Component {
	lines: string[] = [];
	render(): string[] {
		return this.lines;
	}
	invalidate(): void {}
}

async function setup(lines: string[]) {
	const terminal = new VirtualTerminal(30, 5);
	const tui = new TuiMainScreen(terminal);
	const content = new Lines();
	content.lines = lines;
	tui.addChild(content);
	tui.start();
	await terminal.waitForRender();
	const update = async (next: string[]) => {
		content.lines = next;
		tui.requestRender();
		await terminal.waitForRender();
	};
	return { terminal, tui, update };
}

const history = Array.from({ length: 20 }, (_, index) => `line ${index}`);
const trimmed = (rows: string[]) => rows.map((row) => row.trimEnd());

describe("regular renderer: changes above the viewport", () => {
	it("keeps scrollback for an in-place change and draws only the viewport", async () => {
		const { terminal, tui, update } = await setup(history);
		const fullRedraws = tui.fullRedraws;
		const next = [...history];
		next[3] = "line 3 (1s)";
		next[18] = "line 18 changed";
		await update(next);
		assert.strictEqual(tui.fullRedraws, fullRedraws);
		assert.deepStrictEqual(trimmed(terminal.getViewport()), next.slice(15));
		// The scrollback row is stale until the next full redraw.
		assert.strictEqual(trimmed(terminal.getScrollBuffer())[3], "line 3");

		// Changes only above the viewport: nothing to draw.
		const later = [...next];
		later[3] = "line 3 (2s)";
		await update(later);
		assert.strictEqual(tui.fullRedraws, fullRedraws);
		assert.deepStrictEqual(trimmed(terminal.getViewport()), later.slice(15));
		tui.stop();
	});

	it("redraws everything when a change above the viewport moves lines", async () => {
		const { terminal, tui, update } = await setup(history);
		const fullRedraws = tui.fullRedraws;
		const next = [...history.slice(0, 3), "inserted", ...history.slice(3)];
		await update(next);
		assert.strictEqual(tui.fullRedraws, fullRedraws + 1);
		assert.deepStrictEqual(trimmed(terminal.getViewport()), next.slice(16));
		assert.deepStrictEqual(trimmed(terminal.getScrollBuffer()).slice(0, 5), next.slice(0, 5));
		tui.stop();
	});

	it("redraws everything when the unchanged rows above the viewport are one repeated line", async () => {
		// Inserting a line shifts a run of blank lines onto itself: the rows just above the viewport look unchanged.
		const blankRun = [...history.slice(0, 5), ...Array.from({ length: 12 }, () => ""), "a", "b", "c"];
		const { terminal, tui, update } = await setup(blankRun);
		const fullRedraws = tui.fullRedraws;
		const next = [...blankRun.slice(0, 2), "inserted", ...blankRun.slice(2)];
		await update(next);
		assert.strictEqual(tui.fullRedraws, fullRedraws + 1);
		assert.deepStrictEqual(trimmed(terminal.getScrollBuffer()).slice(0, 4), next.slice(0, 4));
		tui.stop();
	});
});
