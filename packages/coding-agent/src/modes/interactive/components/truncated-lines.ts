import { type Component, truncateToWidth } from "@earendil-works/pi-tui";

/**
 * Fixed styled lines, each cut to the render width with `ellipsis` (no wrapping). Keeps the cut lines for the last
 * width, so a block that renders on every frame returns the same array.
 */
export class TruncatedLines implements Component {
	private readonly lines: readonly string[];
	private readonly ellipsis: string;
	private renderedWidth = -1;
	private rendered: string[] = [];

	constructor(lines: readonly string[], ellipsis = "") {
		this.lines = lines;
		this.ellipsis = ellipsis;
	}

	render(width: number): string[] {
		if (width !== this.renderedWidth) {
			this.rendered = this.lines.map((line) => truncateToWidth(line, width, this.ellipsis));
			this.renderedWidth = width;
		}
		return this.rendered;
	}

	invalidate(): void {
		this.renderedWidth = -1;
	}
}
