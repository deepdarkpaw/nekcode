import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import {
	previewVisualLines,
	truncateToVisualLines,
	VisualLinePreview,
} from "../src/modes/interactive/components/visual-truncate.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

/** Output lines styled one by one, as tool renderers style them. */
function styled(lines: string[]): string {
	return lines.map((line) => `\x1b[38;2;120;130;140m${line}\x1b[39m`).join("\n");
}

const samples: Record<string, string> = {
	short: styled(Array.from({ length: 15 }, (_, index) => `line-${index + 1}`)),
	long: styled(Array.from({ length: 12 }, (_, index) => `${index} ${"word ".repeat(index * 7)}end`)),
	json: styled([Array.from({ length: 300 }, (_, index) => `"key${index}":${index}`).join(",")]),
	wide: styled(["表示幅の広い文字が続く行です。".repeat(8), "short", "語".repeat(50)]),
	tabs: styled(["\tindented\tby tabs", "", "after an empty line", "\t\t"]),
	unstyled: "plain\ntext without\nstyles\n\nand an empty line before this one",
	trailing: styled(["one", "two", ""]),
};

describe("previewVisualLines", () => {
	it("keeps the same visual lines as wrapping the whole text", () => {
		for (const [name, text] of Object.entries(samples)) {
			for (const width of [1, 2, 3, 7, 20, 80]) {
				for (const max of [1, 3, 5, 10]) {
					for (const keep of ["start", "end"] as const) {
						for (const padding of [0, 1]) {
							const expected = truncateToVisualLines(text, max, width, padding, keep).visualLines;
							const actual = previewVisualLines(text, max, width, keep, padding).visualLines;
							expect(actual, `${name} width ${width} max ${max} keep ${keep} padding ${padding}`).toEqual(
								expected,
							);
						}
					}
				}
			}
		}
	});

	it("counts output lines not shown in full, not wrapped rows", () => {
		expect(previewVisualLines(samples.short, 10, 80, "start").hiddenLines).toBe(5);
		expect(previewVisualLines(samples.short, 10, 80, "end").hiddenLines).toBe(5);
		expect(previewVisualLines(samples.short, 15, 80, "end").hiddenLines).toBe(0);

		// 100 lines of 300 columns: three rows each at width 100, one row each at width 300.
		const wide = styled(Array.from({ length: 100 }, () => "x".repeat(300)));
		// The last line whole, and the end of the line before it.
		expect(previewVisualLines(wide, 5, 100, "end")).toMatchObject({ hiddenLines: 99 });
		expect(previewVisualLines(wide, 5, 300, "end")).toMatchObject({ hiddenLines: 95 });
		// The rows left out at width 100 would number 295.
		expect(truncateToVisualLines(wide, 5, 100, 0, "end").skippedCount).toBe(295);
	});

	it("counts a cut line as not shown in full", () => {
		for (const keep of ["start", "end"] as const) {
			const preview = previewVisualLines(samples.json, 5, 40, keep);
			expect(preview.visualLines).toHaveLength(5);
			expect(preview.hiddenLines).toBe(1);
		}
	});

	it("pads the kept lines to the width and returns nothing for blank text", () => {
		const { visualLines } = previewVisualLines(samples.wide, 4, 30, "start");
		for (const line of visualLines) expect(visibleWidth(line)).toBe(30);
		expect(previewVisualLines(" \n\t", 5, 30, "end")).toEqual({ visualLines: [], hiddenLines: 0 });
		expect(previewVisualLines("", 5, 30, "end")).toEqual({ visualLines: [], hiddenLines: 0 });
	});
});

describe("VisualLinePreview", () => {
	it("puts the hint for output lines before kept end lines and after kept start lines", () => {
		const formatHint = (hidden: number) => `... (${hidden} hidden)`;
		const end = new VisualLinePreview({ text: samples.json, maxVisualLines: 3, keep: "end", formatHint });
		const endLines = end.render(40).map((line) => stripAnsi(line).trimEnd());
		expect(endLines).toHaveLength(4);
		expect(endLines[0]).toBe("... (1 hidden)");
		expect(endLines[3]).toMatch(/"key299":299$/);

		const start = new VisualLinePreview({ text: samples.short, maxVisualLines: 3, keep: "start", formatHint });
		expect(start.render(40).map((line) => stripAnsi(line).trimEnd())).toEqual([
			"line-1",
			"line-2",
			"line-3",
			"... (12 hidden)",
		]);
	});
});
