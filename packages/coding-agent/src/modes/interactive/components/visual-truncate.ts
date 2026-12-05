/**
 * Shared utility for truncating text to visual lines (accounting for line wrapping).
 * Used by both tool-execution.ts and bash-execution.ts for consistent behavior.
 */

import { type Component, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export interface VisualTruncateResult {
	/** The visual lines to display */
	visualLines: string[];
	/** Number of visual lines that were skipped (hidden) */
	skippedCount: number;
}

/**
 * Truncate text to a maximum number of visual lines (from the end).
 * This accounts for line wrapping based on terminal width.
 *
 * @param text - The text content (may contain newlines)
 * @param maxVisualLines - Maximum number of visual lines to show
 * @param width - Terminal/render width
 * @param paddingX - Horizontal padding for Text component (default 0).
 *                   Use 0 when result will be placed in a Box (Box adds its own padding).
 *                   Use 1 when result will be placed in a plain Container.
 * @returns The truncated visual lines and count of skipped lines
 */
export function truncateToVisualLines(
	text: string,
	maxVisualLines: number,
	width: number,
	paddingX: number = 0,
	keep: "start" | "end" = "end",
): VisualTruncateResult {
	if (!text) {
		return { visualLines: [], skippedCount: 0 };
	}

	// Create a temporary Text component to render and get visual lines
	const tempText = new Text(text, paddingX, 0);
	const allVisualLines = tempText.render(width);

	if (allVisualLines.length <= maxVisualLines) {
		return { visualLines: allVisualLines, skippedCount: 0 };
	}

	// Take the last N visual lines
	const truncatedLines =
		keep === "start" ? allVisualLines.slice(0, maxVisualLines) : allVisualLines.slice(-maxVisualLines);
	const skippedCount = allVisualLines.length - maxVisualLines;

	return { visualLines: truncatedLines, skippedCount };
}

/** The visual lines a preview keeps, and how many output lines it does not show in full. */
export interface VisualLinePreviewResult {
	visualLines: string[];
	/**
	 * Output lines (separated by newlines, whatever the width) not shown in full: the lines left out plus the line the
	 * preview cuts, if any. Like the "N more lines" of other tool previews, it never counts wrapped rows.
	 */
	hiddenLines: number;
}

/**
 * The first or last `maxVisualLines` visual lines of `text` at `width`, as `new Text(text, paddingX, 0)` renders them,
 * but wrapping only the output lines the preview keeps: a long output costs what its preview shows. Styles must not
 * run past a line break (each output line styled on its own), since the lines left out are not read.
 */
export function previewVisualLines(
	text: string,
	maxVisualLines: number,
	width: number,
	keep: "start" | "end",
	paddingX = 0,
): VisualLinePreviewResult {
	if (!text || text.trim() === "") return { visualLines: [], hiddenLines: 0 };
	const lines = text.split(/\r\n|\r|\n/);
	// Margins shrink on narrow widths so content and margins fit, as in `Text`.
	const margin = " ".repeat(Math.min(paddingX, Math.max(0, Math.floor((width - 1) / 2))));
	const contentWidth = Math.max(1, width - margin.length * 2);
	const step = keep === "end" ? -1 : 1;
	const kept: string[][] = [];
	let rows = 0;
	let index = keep === "end" ? lines.length - 1 : 0;
	for (; index >= 0 && index < lines.length; index += step) {
		const wrapped = wrapTextWithAnsi(lines[index].replace(/\t/g, "   "), contentWidth);
		kept.push(wrapped);
		rows += wrapped.length;
		if (rows >= maxVisualLines) break;
	}
	const left = keep === "end" ? Math.max(0, index) : Math.max(0, lines.length - 1 - index);
	const cut = rows > maxVisualLines;
	if (cut) {
		const last = kept[kept.length - 1];
		const shown = Math.max(0, last.length - (rows - maxVisualLines));
		kept[kept.length - 1] = keep === "end" ? last.slice(last.length - shown) : last.slice(0, shown);
	}
	if (keep === "end") kept.reverse();
	const visualLines = kept.flat().map((line) => {
		const withMargins = margin + line + margin;
		return withMargins + " ".repeat(Math.max(0, width - visibleWidth(withMargins)));
	});
	return { visualLines, hiddenLines: left + (cut ? 1 : 0) };
}

export interface VisualLinePreviewOptions {
	/** Styled text; may contain newlines, but no style may run past one (style each output line on its own). */
	text: string;
	maxVisualLines: number;
	/** Which visual lines to keep. The hint goes before kept end lines and after kept start lines. */
	keep: "start" | "end";
	/** Styled hint line for the number of output lines not shown in full (see `VisualLinePreviewResult`). */
	formatHint: (hidden: number) => string;
}

/**
 * Collapsed tool output limited to a number of visual lines, like bash output. Limiting logical
 * lines instead lets a single long line (such as minified JSON) wrap across the whole screen.
 * Caches its lines per width, since it renders on every frame for every result in the transcript.
 */
export class VisualLinePreview implements Component {
	private options: VisualLinePreviewOptions;
	private cachedWidth: number | undefined;
	private cachedLines: string[] | undefined;

	constructor(options: VisualLinePreviewOptions) {
		this.options = options;
	}

	render(width: number): string[] {
		if (this.cachedLines === undefined || this.cachedWidth !== width) {
			const { text, maxVisualLines, keep, formatHint } = this.options;
			const preview = previewVisualLines(text, maxVisualLines, width, keep);
			const lines = preview.visualLines;
			if (preview.hiddenLines > 0) {
				const hint = truncateToWidth(formatHint(preview.hiddenLines), width, "...");
				this.cachedLines = keep === "start" ? [...lines, hint] : [hint, ...lines];
			} else {
				this.cachedLines = lines;
			}
			this.cachedWidth = width;
		}
		return this.cachedLines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}
