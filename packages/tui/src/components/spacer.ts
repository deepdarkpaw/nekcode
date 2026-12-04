import type { Component } from "../tui.ts";

/**
 * Spacer component that renders empty lines
 */
export class Spacer implements Component {
	private lines: number;
	private rendered: string[] = [];

	constructor(lines: number = 1) {
		this.lines = lines;
	}

	setLines(lines: number): void {
		this.lines = lines;
	}

	invalidate(): void {
		// No cached state to invalidate currently
	}

	render(_width: number): string[] {
		// The same array while the line count stays: parents can tell nothing changed.
		if (this.rendered.length !== this.lines) this.rendered = Array.from({ length: this.lines }, () => "");
		return this.rendered;
	}
}
