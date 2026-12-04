import assert from "node:assert";
import { describe, it } from "node:test";
import { CURSOR_MARKER } from "../src/tui.ts";
import { extractAnsiCode, truncateToWidth, visibleWidth } from "../src/utils.ts";

/**
 * Differential test for truncateToWidth's "already fits" fast path. Before it, every non-ASCII or styled line ran the
 * grapheme scan below and was returned unchanged (padded by the scanned width) exactly when the scan's total width
 * fit. Text that overflows still runs that scan, so comparing the fit decision and the returned text covers the
 * whole old/new difference.
 *
 * Grapheme clusters split by an escape sequence (a ZWJ sequence with a color code inside it) are left out: the scan
 * measured each side separately, while the renderer's own visibleWidth (and now the fast path) measures the joined
 * cluster.
 */
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The old scan's total width: escape sequences skipped, tabs 3 columns, runs between them segmented separately. */
function scannedWidth(text: string): number {
	let width = 0;
	let i = 0;
	while (i < text.length) {
		const ansi = extractAnsiCode(text, i);
		if (ansi) {
			i += ansi.length;
			continue;
		}
		if (text[i] === "\t") {
			width += 3;
			i++;
			continue;
		}
		let end = i;
		while (end < text.length && text[end] !== "\t" && !extractAnsiCode(text, end)) end++;
		for (const { segment } of segmenter.segment(text.slice(i, end))) width += visibleWidth(segment);
		i = end;
	}
	return width;
}

/** Seeded generator, so a failure reproduces. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 0x100000000;
	};
}

const STYLES = ["\x1b[31m", "\x1b[1;38;5;208m", "\x1b[0m", "\x1b[38;2;10;20;30m", "\x1b[39m", "\x1b[22m"];
const MARKERS = [
	"\x1b]8;;https://example.com/a?b=c\x07",
	"\x1b]8;;\x07",
	"\x1b]8;id=x;file:///tmp/x\x1b\\",
	"\x1b]8;;\x1b\\",
	"\x1b]133;A\x07",
	"\x1b]133;B\x1b\\",
	CURSOR_MARKER,
];
const GRAPHEMES = [
	"a",
	"Z",
	" ",
	"~",
	"\t",
	"·",
	"↑",
	"↓",
	"✓",
	"●",
	"◌",
	"─",
	"│",
	"界",
	"文",
	"字",
	"ｱ",
	"Ａ",
	"🙂",
	"👍🏽",
	"👨‍👩‍👧",
	"🇯🇵",
	"é",
	"e\u0301",
	"\u0e01\u0e33",
	"न्दी",
	"\u200b",
	"🙂\ufe0f",
	"\x1bnot-a-sequence",
	"\x1b[31",
];

function corpus(): string[] {
	const next = random(20261115);
	const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
	const lines: string[] = [
		"plain ascii line",
		"\x1b[31mred\x1b[0m and plain",
		"\x1b[38;5;244m  · subagent ↑ 1.2k ↓ 345 ✓ done\x1b[39m",
		"│ 界面 │ ✓ │",
		`${CURSOR_MARKER}cursor here`,
		"\x1b]8;;https://example.com\x07link\x1b]8;;\x07 after",
		"\x1b]133;A\x07> prompt",
		"tab\tseparated\tcolumns",
		"unterminated \x1b]8;;https://example.com",
		"unterminated csi \x1b[38;5",
		"🙂界🙂界🙂界",
		"",
	];
	for (let index = 0; index < 600; index++) {
		let line = "";
		const length = 1 + Math.floor(next() * 40);
		for (let part = 0; part < length; part++) {
			const choice = next();
			if (choice < 0.15) line += pick(STYLES);
			else if (choice < 0.2) line += pick(MARKERS);
			else line += pick(GRAPHEMES);
		}
		lines.push(line);
	}
	return lines;
}

describe("truncateToWidth fast path", () => {
	it("returns exactly what the grapheme scan returned for text that fits, and truncates the rest", () => {
		let fitting = 0;
		let truncated = 0;
		for (const text of corpus()) {
			const width = scannedWidth(text);
			for (const maxWidth of [1, 2, 3, 5, 8, 13, 20, 40, 80, 120, 200]) {
				for (const pad of [false, true]) {
					const result = truncateToWidth(text, maxWidth, "...", pad);
					// The ellipsis wider than the column and plain ASCII have their own branches before the scan.
					if (maxWidth <= 3 || text.length === 0) continue;
					if (width <= maxWidth) {
						fitting++;
						assert.strictEqual(result, pad ? text + " ".repeat(maxWidth - width) : text, JSON.stringify(text));
					} else {
						truncated++;
						assert.notStrictEqual(result, text, JSON.stringify(text));
						assert.ok(visibleWidth(result) <= maxWidth, JSON.stringify({ text, maxWidth, result }));
					}
				}
			}
		}
		assert.ok(fitting > 1000 && truncated > 1000, `fitting ${fitting}, truncated ${truncated}`);
	});

	it("pads fitting styled and wide text to the requested width", () => {
		assert.strictEqual(truncateToWidth("\x1b[31m界\x1b[0m", 5, "...", true), "\x1b[31m界\x1b[0m   ");
		assert.strictEqual(truncateToWidth(`${CURSOR_MARKER}ab\tc`, 10, "...", true), `${CURSOR_MARKER}ab\tc    `);
	});
});
