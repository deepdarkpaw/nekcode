import assert from "node:assert";
import { describe, it } from "node:test";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { renderLayoutFrame, replaceScrollbarCell } from "../src/layout.ts";
import { isImageLine } from "../src/terminal-image.ts";
import {
	extractAnsiCode,
	getActiveBackgroundAnsi,
	getGraphemeCellRange,
	sliceByColumn,
	visibleWidth,
} from "../src/utils.ts";

/** The scrollbar cell replacement before lines short of the column were appended to directly. */
function slicedScrollbarCell(
	line: string,
	column: number,
	totalWidth: number,
	replacement: string,
	preserveTargetBackground: boolean,
): string {
	if (isImageLine(line)) return line;
	const graphemeRange = getGraphemeCellRange(line, column);
	const start = graphemeRange?.start ?? column;
	const end = graphemeRange?.end ?? column + 1;
	const before = sliceByColumn(line, 0, start, true);
	const target = sliceByColumn(line, start, end - start, true);
	const after = sliceByColumn(line, end, Math.max(0, totalWidth - end), true);
	let targetPrefix = "";
	let targetIndex = 0;
	while (targetIndex < target.length) {
		const ansi = extractAnsiCode(target, targetIndex);
		if (!ansi) break;
		targetPrefix += ansi.code;
		targetIndex += ansi.length;
	}
	const beforePadding = " ".repeat(Math.max(0, start - visibleWidth(before)));
	const cellPaddingBefore = " ".repeat(Math.max(0, column - start));
	const cellPaddingAfter = " ".repeat(Math.max(0, end - column - 1));
	const targetStyle = `\x1b[0m\x1b]8;;\x07${preserveTargetBackground ? getActiveBackgroundAnsi(targetPrefix) : ""}`;
	return `${before}${beforePadding}${targetStyle}${cellPaddingBefore}${replacement}${cellPaddingAfter}${after}`;
}

const LINES = [
	"",
	"short",
	"\x1b[31mred\x1b[39m text",
	"\x1b[42mgreen background\x1b[49m",
	"\x1b[42mgreen to the end",
	"界面界面界",
	"\x1b]8;;https://example.com\x07link\x1b]8;;\x07 tail",
	"trailing codes\x1b[0m\x1b[39m",
	"x".repeat(19),
	"x".repeat(20),
	"\x1b[44m" + "y".repeat(20) + "\x1b[49m",
	"界".repeat(10),
	`${"a".repeat(18)}界`,
];

describe("scrollbar painting", () => {
	it("appends to lines short of the column exactly as slicing them did", () => {
		for (const line of LINES) {
			for (const column of [0, 5, 10, 18, 19]) {
				for (const preserve of [false, true]) {
					const replacement = "\x1b[36m┃\x1b[39m";
					assert.strictEqual(
						replaceScrollbarCell(line, column, 20, replacement, preserve),
						slicedScrollbarCell(line, column, 20, replacement, preserve),
						JSON.stringify({ line, column, preserve }),
					);
				}
			}
		}
	});

	it("paints the same frame after scrolling as a scroll view painted for the first time", () => {
		const source = Array.from({ length: 30 }, (_, index) =>
			index % 3 === 0 ? `\x1b[42mrow ${index} with background\x1b[49m` : `row ${index} 界面`,
		).join("\n");
		for (const scrollbar of ["auto", "always"] as const) {
			const styles = {
				scrollbar,
				scrollbarTrackStyle: (text: string) => `\x1b[90m${text}\x1b[39m`,
				scrollbarThumbStyle: (text: string) => `\x1b[36m${text}\x1b[39m`,
			};
			const scrolled = new ScrollView(new Text(source, 0, 0), styles);
			renderLayoutFrame(scrolled, 24, 8, () => {});
			for (let step = 0; step < 5; step++) {
				scrolled.scrollBy(1);
				const frame = renderLayoutFrame(scrolled, 24, 8, () => {});
				const fresh = new ScrollView(new Text(source, 0, 0), styles);
				renderLayoutFrame(fresh, 24, 8, () => {});
				fresh.scrollBy(scrolled.scrollTop);
				assert.deepStrictEqual(
					frame.lines,
					renderLayoutFrame(fresh, 24, 8, () => {}).lines,
					`${scrollbar} ${step}`,
				);
			}
		}
	});
});
