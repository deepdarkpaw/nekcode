import { Box, Container, Markdown, type MarkdownTheme, MouseRegion, Spacer, Text } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { keyText } from "./keybinding-hints.ts";

export interface SummaryMessageText {
	/** Label in brackets, such as `compaction`. */
	label: string;
	/** Summary markdown shown when expanded. */
	summary: string;
	/** Title: bold above the expanded summary, and the collapsed line. */
	title: string;
	/** Collapsed line before the expand hint; defaults to the title. */
	collapsed?: string;
}

/**
 * A summary message (branch or compaction) with collapsed/expanded state; a click toggles it. Uses the custom
 * message background for visual consistency.
 */
export class SummaryMessageComponent extends Box {
	private expanded = false;
	private readonly text: SummaryMessageText;
	private readonly markdownTheme: MarkdownTheme;

	constructor(text: SummaryMessageText, markdownTheme: MarkdownTheme) {
		super(1, 1, (t) => theme.bg("customMessageBg", t));
		this.text = text;
		this.markdownTheme = markdownTheme;
		this.updateDisplay();
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.updateDisplay();
	}

	private updateDisplay(): void {
		this.clear();
		const { label, summary, title, collapsed } = this.text;
		const content = new Container();
		content.addChild(new Text(theme.fg("customMessageLabel", `\x1b[1m[${label}]\x1b[22m`), 0, 0));
		content.addChild(new Spacer(1));
		if (this.expanded) {
			content.addChild(
				new Markdown(`**${title}**\n\n${summary}`, 0, 0, this.markdownTheme, {
					color: (text: string) => theme.fg("customMessageText", text),
				}),
			);
		} else {
			content.addChild(
				new Text(
					theme.fg("customMessageText", `${collapsed ?? title} (`) +
						theme.fg("dim", keyText("app.tools.expand")) +
						theme.fg("customMessageText", " to expand)"),
					0,
					0,
				),
			);
		}
		this.addChild(
			new MouseRegion(content, (event) => {
				if (event.type !== "click" || event.button !== "left") return undefined;
				this.setExpanded(!this.expanded);
				return { handled: true };
			}),
		);
	}
}
