/** OSC 133 marks around a message's lines, so terminals can jump between prompts. */
const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

/**
 * Marks a component's rendered lines as one prompt zone. The marked lines are a copy, kept while the component
 * renders the same array: rendered arrays may be cached by their component and must not change in place.
 */
export class PromptZone {
	private source: readonly string[] | undefined;
	private marked: string[] = [];

	mark(lines: string[]): string[] {
		if (lines.length === 0) return lines;
		if (lines !== this.source) {
			const marked = lines.slice();
			const last = marked.length - 1;
			marked[0] = OSC133_ZONE_START + marked[0];
			marked[last] = OSC133_ZONE_END + OSC133_ZONE_FINAL + marked[last];
			this.source = lines;
			this.marked = marked;
		}
		return this.marked;
	}
}
