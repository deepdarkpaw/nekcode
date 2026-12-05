/**
 * The collapsed output of a user `!` command: the last 20 rows, and a hint counting the output lines not shown in
 * full, lines whose wrapped rows the preview cuts included.
 */
import type { TUI } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { BashExecutionComponent } from "../src/modes/interactive/components/bash-execution.ts";
import { truncateToVisualLines } from "../src/modes/interactive/components/visual-truncate.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const tui = {
	terminal: { columns: 80, rows: 24 },
	addInterval: () => ({ dispose: () => {} }),
	removeInterval: () => {},
	requestRender: () => {},
} as unknown as TUI;

function finished(lines: string[], expanded = false): BashExecutionComponent {
	const component = new BashExecutionComponent("cmd", tui);
	component.appendOutput(lines.join("\n"));
	component.setComplete(0, false);
	if (expanded) component.setExpanded(true);
	return component;
}

/** The rows the preview has always shown: the last 20 rows of a blank row and the last 20 output lines. */
function previewRows(lines: string[], width: number): string[] {
	const styled = lines
		.slice(-20)
		.map((line) => theme.fg("muted", line))
		.join("\n");
	return truncateToVisualLines(`\n${styled}`, 20, width, 1).visualLines;
}

/** Output lines not shown in full: from the last line, the lines whose rows all fit in 20 rows are shown. */
function hiddenLines(lines: string[], width: number): number {
	let rows = 0;
	let shown = 0;
	for (let index = lines.length - 1; index >= 0; index--) {
		const styled = theme.fg("muted", lines[index]);
		rows += truncateToVisualLines(styled, Number.POSITIVE_INFINITY, width, 1).visualLines.length;
		if (rows > 20) break;
		shown++;
	}
	return lines.length - shown;
}

const short = (count: number, from = 1) => Array.from({ length: count }, (_, index) => `short ${from + index}`);
const long = (count: number, length: number, from = 1) =>
	Array.from({ length: count }, (_, index) => `${from + index}:${"x".repeat(length)}`);

const outputs: Record<string, string[]> = {
	"a few lines": short(3),
	"exactly 20 lines": short(20),
	"25 lines": short(25),
	"6 wrapped lines": long(6, 300),
	"7 wrapped lines": long(7, 200),
	"20 short then 10 wrapped lines": [...short(20), ...long(10, 200, 21)],
	"one very long line": long(1, 5000),
	"wide characters and tabs": [
		"\tindented",
		"表示幅の広い文字が続く行です。".repeat(12),
		...short(4),
		"語".repeat(90),
	],
};

describe("BashExecutionComponent collapsed preview", () => {
	beforeAll(() => {
		initTheme(undefined, false);
	});

	it("shows the same rows as before and counts the lines it does not show in full", () => {
		for (const [name, lines] of Object.entries(outputs)) {
			for (const width of [3, 40, 80, 120]) {
				const rendered = finished(lines).render(width);
				const text = stripAnsi(rendered.join("\n"));
				expect(rendered.join("\n"), `${name} at ${width}`).toContain(previewRows(lines, width).join("\n"));
				// At width 3 the hint itself wraps one character per row.
				if (width < 40) continue;
				const hidden = hiddenLines(lines, width);
				if (hidden === 0) expect(text, `${name} at ${width}`).not.toContain("more line");
				else
					expect(text, `${name} at ${width}`).toContain(`... ${hidden} more ${hidden === 1 ? "line" : "lines"} (`);
			}
		}
	});

	it("counts lines the wrapped rows leave out or cut, not only the lines before the last 20", () => {
		// Six lines of four rows each at width 80: the first is left out, though there are only six lines.
		expect(stripAnsi(finished(long(6, 300)).render(80).join("\n"))).toContain("... 1 more line (");
		// The last ten lines take three rows each: six fit, one is cut, and the 23 lines above them are left out.
		const mixed = finished([...short(20), ...long(10, 200, 21)]);
		expect(stripAnsi(mixed.render(80).join("\n"))).toContain("... 24 more lines (");
		// Without wrapping only the lines before the last 20 are hidden, as before.
		expect(stripAnsi(finished(short(25)).render(80).join("\n"))).toContain("... 5 more lines (");
	});

	it("recounts when the width changes", () => {
		const component = finished([...short(20), ...long(10, 150, 21)]);
		expect(stripAnsi(component.render(200).join("\n"))).toContain("... 10 more lines (");
		expect(stripAnsi(component.render(80).join("\n"))).toContain("... 20 more lines (");
		expect(stripAnsi(component.render(200).join("\n"))).toContain("... 10 more lines (");
	});

	it("offers to collapse expanded output whenever the preview would hide some of it", () => {
		expect(stripAnsi(finished(long(6, 300), true).render(80).join("\n"))).toContain("to collapse");
		expect(stripAnsi(finished(short(3), true).render(80).join("\n"))).not.toContain("to collapse");
	});
});
