import assert from "node:assert";
import { describe, it } from "node:test";
import { encodeKitty } from "../src/terminal-image.ts";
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

/** Counts the lines it normalizes and the writes it sends. */
class CountingMainScreen extends TuiMainScreen {
	resetLines = 0;
	protected override resetLine(line: string): string {
		this.resetLines++;
		return super.resetLine(line);
	}
}

describe("regular renderer line cache", () => {
	it("normalizes only the lines that changed since the last frame", async () => {
		const terminal = new VirtualTerminal(60, 10);
		const tui = new CountingMainScreen(terminal);
		const content = new Lines();
		const history = Array.from({ length: 200 }, (_, index) => `\x1b[3mline\t${index}\x1b[23m ร้ำ`);
		content.lines = [...history, "status 0"];
		tui.addChild(content);
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(tui.resetLines, 201);

		for (let frame = 1; frame <= 3; frame++) {
			content.lines = [...history, `status ${frame}`];
			tui.requestRender();
			await terminal.waitForRender();
		}
		assert.strictEqual(tui.resetLines, 204);
		assert.ok(terminal.getViewport().some((row) => row.includes("status 3")));
		// Tabs and Thai AM are still normalized on reused lines.
		assert.ok(terminal.getViewport().some((row) => row.includes("line   199")));
		tui.stop();
	});

	it("still deletes and redraws kitty images next to reused lines", async () => {
		const terminal = new VirtualTerminal(60, 10);
		const tui = new TuiMainScreen(terminal);
		const content = new Lines();
		const image = encodeKitty("AAAA", { columns: 4, rows: 1, imageId: 7 });
		content.lines = ["before", image, "after"];
		tui.addChild(content);
		const writes: string[] = [];
		const write = terminal.write.bind(terminal);
		terminal.write = (data: string) => {
			writes.push(data);
			write(data);
		};
		tui.start();
		await terminal.waitForRender();

		writes.length = 0;
		content.lines = ["before", "after"];
		tui.requestRender();
		await terminal.waitForRender();
		assert.ok(writes.join("").includes("\x1b_Ga=d,d=I,i=7"), "the removed image is deleted");
		tui.stop();
	});
});
