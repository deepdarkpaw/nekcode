/**
 * Component for displaying bash command execution with streaming output.
 */

import { type Component, Container, Loader, Spacer, Text, type TUI } from "@earendil-works/pi-tui";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type TruncationResult,
	truncateTail,
} from "../../../core/tools/truncate.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import { previewVisualLines, type VisualLinePreviewResult } from "./visual-truncate.ts";

// Preview line limit when not expanded (matches tool execution behavior)
const PREVIEW_LINES = 20;

export class BashExecutionComponent extends Container {
	private command: string;
	private outputLines: string[] = [];
	private status: "running" | "complete" | "cancelled" | "error" = "running";
	private exitCode: number | undefined = undefined;
	private loader: Loader;
	private truncationResult?: TruncationResult;
	private fullOutputPath?: string;
	private expanded = false;
	private contentContainer: Container;

	constructor(command: string, ui: TUI, excludeFromContext = false) {
		super();
		this.command = command;

		// Use dim border for excluded-from-context commands (!! prefix)
		const colorKey = excludeFromContext ? "dim" : "bashMode";
		const borderColor = (str: string) => theme.fg(colorKey, str);

		// Add spacer
		this.addChild(new Spacer(1));

		// Top border
		this.addChild(new DynamicBorder(borderColor));

		// Content container (holds dynamic content between borders)
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		// Command header
		const header = new Text(theme.fg(colorKey, theme.bold(`$ ${command}`)), 1, 0);
		this.contentContainer.addChild(header);

		// Loader
		this.loader = new Loader(
			ui,
			(spinner) => theme.fg(colorKey, spinner),
			(text) => theme.fg("muted", text),
			`Running... (${keyText("tui.select.cancel")} to cancel)`, // Plain text for loader
		);
		this.contentContainer.addChild(this.loader);

		// Bottom border
		this.addChild(new DynamicBorder(borderColor));
	}

	/**
	 * Set whether the output is expanded (shows full output) or collapsed (preview only).
	 */
	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.updateDisplay();
	}

	appendOutput(chunk: string): void {
		// Strip ANSI codes and normalize line endings
		// Note: binary data is already sanitized in tui-renderer.ts executeBashCommand
		const clean = stripAnsi(chunk).replace(/\r\n/g, "\n").replace(/\r/g, "\n");

		// Append to output lines
		const newLines = clean.split("\n");
		if (this.outputLines.length > 0 && newLines.length > 0) {
			// Append first chunk to last line (incomplete line continuation)
			this.outputLines[this.outputLines.length - 1] += newLines[0];
			this.outputLines.push(...newLines.slice(1));
		} else {
			this.outputLines.push(...newLines);
		}

		this.updateDisplay();
	}

	setComplete(
		exitCode: number | undefined,
		cancelled: boolean,
		truncationResult?: TruncationResult,
		fullOutputPath?: string,
	): void {
		this.exitCode = exitCode;
		this.status = cancelled
			? "cancelled"
			: exitCode !== 0 && exitCode !== undefined && exitCode !== null
				? "error"
				: "complete";
		this.truncationResult = truncationResult;
		this.fullOutputPath = fullOutputPath;

		// Stop loader
		this.loader.stop();

		this.updateDisplay();
	}

	private updateDisplay(): void {
		// Apply truncation for LLM context limits (same limits as bash tool)
		const fullOutput = this.outputLines.join("\n");
		const contextTruncation = truncateTail(fullOutput, {
			maxLines: DEFAULT_MAX_LINES,
			maxBytes: DEFAULT_MAX_BYTES,
		});

		// Get the lines to potentially display (after context truncation)
		const availableLines = contextTruncation.content ? contextTruncation.content.split("\n") : [];

		// The collapsed preview shows the last PREVIEW_LINES rows, which all come from the last PREVIEW_LINES lines.
		const previewLogicalLines = availableLines.slice(-PREVIEW_LINES);
		const linesAbove = availableLines.length - previewLogicalLines.length;
		const preview = collapsedPreview(previewLogicalLines.map((line) => theme.fg("muted", line)).join("\n"));
		/** Output lines the collapsed preview does not show in full at `width`, lines its wrapped rows cut included. */
		const hiddenAt = (width: number) => linesAbove + preview(width).hiddenLines;

		// Rebuild content container
		this.contentContainer.clear();

		// Command header
		const header = new Text(theme.fg("bashMode", theme.bold(`$ ${this.command}`)), 1, 0);
		this.contentContainer.addChild(header);

		// Output
		if (availableLines.length > 0) {
			if (this.expanded) {
				// Show all lines
				const displayText = availableLines.map((line) => theme.fg("muted", line)).join("\n");
				this.contentContainer.addChild(new Text(`\n${displayText}`, 1, 0));
			} else {
				this.contentContainer.addChild(
					widthCached((width) => {
						const rows = preview(width).visualLines;
						// A blank row separates the output from the command while the preview has room for it.
						return rows.length > 0 && rows.length < PREVIEW_LINES ? [" ".repeat(width), ...rows] : rows;
					}),
				);
			}
		}

		// Loader or status
		if (this.status === "running") {
			this.contentContainer.addChild(this.loader);
		} else {
			const statusParts: string[] = [];

			if (this.status === "cancelled") {
				statusParts.push(theme.fg("warning", "(cancelled)"));
			} else if (this.status === "error") {
				statusParts.push(theme.fg("error", `(exit ${this.exitCode})`));
			}

			// Add truncation warning (context truncation, not preview truncation)
			const wasTruncated = this.truncationResult?.truncated || contextTruncation.truncated;
			if (wasTruncated && this.fullOutputPath) {
				statusParts.push(theme.fg("warning", `Output truncated. Full output: ${this.fullOutputPath}`));
			}

			// How many lines the collapsed preview hides depends on the width its rows wrap at.
			const expanded = this.expanded;
			this.contentContainer.addChild(
				widthCached((width) => {
					const hidden = hiddenAt(width);
					const parts = hidden > 0 ? [hiddenHint(hidden, expanded), ...statusParts] : statusParts;
					return parts.length > 0 ? new Text(`\n${parts.join("\n")}`, 1, 0).render(width) : [];
				}),
			);
		}
	}

	/**
	 * Get the raw output for creating BashExecutionMessage.
	 */
	getOutput(): string {
		return this.outputLines.join("\n");
	}

	/**
	 * Get the command that was executed.
	 */
	getCommand(): string {
		return this.command;
	}
}

/**
 * The collapsed preview of styled output lines at a width, computed once per width for both the output rows and the
 * hint below them.
 */
function collapsedPreview(text: string): (width: number) => VisualLinePreviewResult {
	let cachedWidth: number | undefined;
	let cached: VisualLinePreviewResult | undefined;
	return (width) => {
		if (cached === undefined || cachedWidth !== width) {
			cached = previewVisualLines(text, PREVIEW_LINES, width, "end", 1);
			cachedWidth = width;
		}
		return cached;
	};
}

/** Lines computed from the render width, recomputed only when the width changes. */
function widthCached(render: (width: number) => string[]): Component {
	let cachedWidth: number | undefined;
	let cachedLines: string[] | undefined;
	return {
		render: (width) => {
			if (cachedLines === undefined || cachedWidth !== width) {
				cachedLines = render(width);
				cachedWidth = width;
			}
			return cachedLines;
		},
		invalidate: () => {
			cachedWidth = undefined;
			cachedLines = undefined;
		},
	};
}

/** The hint for output lines the collapsed preview does not show in full, or how to collapse the expanded output. */
function hiddenHint(hidden: number, expanded: boolean): string {
	if (expanded)
		return `${theme.fg("muted", "(")}${keyHint("app.tools.expand", "to collapse")}${theme.fg("muted", ")")}`;
	const count = `... ${hidden} more ${hidden === 1 ? "line" : "lines"} (`;
	return `${theme.fg("muted", count)}${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}
