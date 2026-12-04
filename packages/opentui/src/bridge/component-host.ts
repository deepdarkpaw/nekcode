/**
 * OpenTUI renderable that hosts a pi-tui `Component`.
 *
 * The component renders ANSI lines for the host's layout width. The host parses them into styled
 * text (a selectable `TextRenderable`, so transcript selection includes bridged content), forwards
 * keys and pastes through the facade TUI's input pipeline to the focused pi-tui component, mirrors
 * focus to the facade TUI (so focusable components draw their cursor), and re-renders when the
 * width changes or the facade TUI receives a render request (spinners, async results). A hidden
 * host or one scrolled off screen catches up on render requests when it is drawn or read again. After a width
 * change, hosts on screen lay out at once and hosts far from it over the next frames; during a burst of resizes
 * every host keeps its lines until the burst settles.
 */

import type { Component } from "@earendil-works/pi-tui";
import {
	type KeyEvent,
	type OptimizedBuffer,
	type PasteEvent,
	Renderable,
	type RenderableOptions,
	type RenderContext,
	type RGBA,
	ScrollBoxRenderable,
	StyledText,
	TextRenderable,
} from "@opentui/core";
import { type LineHighlights, parseAnsiLine, parseAnsiLines, parsedLinesToChunks } from "./ansi.ts";
import type { FacadeTui } from "./facade-tui.ts";
import { keyToSequence, pasteToSequence } from "./input.ts";

export interface ComponentHostOptions extends Omit<RenderableOptions<ComponentHostRenderable>, "width" | "height"> {
	component: Component;
	tui: FacadeTui;
	/** Foreground for text without an explicit color. */
	fg?: RGBA | string;
	/** Background behind the component's lines. Transparent by default. */
	bg?: RGBA | string;
	/** Width in cells or percent. Defaults to the full parent width. */
	width?: number | `${number}%`;
	/** Accept keyboard focus. Defaults to whether the component has `handleInput`. */
	focusable?: boolean;
	/** Call the component's `dispose()` when the host is destroyed. Defaults to true. */
	disposeComponent?: boolean;
	/** Allow mouse text selection. Defaults to true. */
	selectable?: boolean;
	/**
	 * Which pi-tui component becomes the facade's focused component when this host gains OpenTUI
	 * focus: `true` (default) for `component`, `false` for none, or a function for region hosts
	 * (the editor slot) whose focus target is a component inside them.
	 */
	syncFocus?: boolean | (() => Component | null);
	/**
	 * Hide leading and trailing full-width `─` rule lines. pi-tui selectors frame themselves with
	 * such rules; inside a rounded panel the panel border replaces them.
	 */
	trimRules?: boolean;
}

const RULE_LINE = /^─+$/;

function plainText(line: string): string {
	return parseAnsiLine(line)
		.segments.map((segment) => segment.text)
		.join("")
		.trim();
}

/**
 * `lines` without the outer rule lines (see `ComponentHostOptions.trimRules`): leading rules and
 * the blank lines before them, and trailing rules and the blank lines after them. Blank lines
 * between a rule and the content stay (they are the component's own padding).
 */
export function trimRuleLines(lines: readonly string[]): string[] {
	const text = lines.map(plainText);
	let start = 0;
	let end = lines.length;
	let next = start;
	while (next < end && text[next] === "") next++;
	if (next < end && RULE_LINE.test(text[next] ?? "")) {
		start = next;
		while (start < end && RULE_LINE.test(text[start] ?? "")) start++;
	}
	let previous = end;
	while (previous > start && text[previous - 1] === "") previous--;
	if (previous > start && RULE_LINE.test(text[previous - 1] ?? "")) {
		end = previous;
		while (end > start && RULE_LINE.test(text[end - 1] ?? "")) end--;
	}
	return lines.slice(start, end);
}

function sameLines(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false;
	return true;
}

export class ComponentHostRenderable extends Renderable {
	readonly component: Component;
	private readonly tui: FacadeTui;
	private readonly text: TextRenderable;
	private readonly disposeComponent: boolean;
	private readonly focusTarget: (() => Component | null) | undefined;
	private readonly trimRules: boolean;
	private renderedWidth = -1;
	private renderedGeneration = -1;
	private seenInvalidation: number;
	private forceRender = false;
	private lastLines: string[] = [];
	/** The lines last shown, as they were then: components may change a returned array in place. */
	private shownLines: readonly string[] = [];
	/** A render request arrived while the host was hidden or off screen; it re-renders once drawn or read. */
	private stale = false;
	/** `tui.catchUpGeneration` when the host became stale: a later catch-up renders it even off screen. */
	private staleAt = 0;
	/** This host alone asked to re-render (see `requestOwnRender`). */
	private ownRequest = false;
	private highlights: LineHighlights | undefined;
	private contentVersion = 0;
	private cursorPosition: { row: number; col: number } | undefined;

	constructor(ctx: RenderContext, options: ComponentHostOptions) {
		const {
			component,
			tui,
			fg,
			bg,
			width,
			focusable,
			disposeComponent,
			selectable,
			syncFocus,
			trimRules,
			...renderableOptions
		}: ComponentHostOptions = options;
		super(ctx, {
			flexDirection: "column",
			flexShrink: 0,
			...renderableOptions,
			width: width ?? "100%",
			height: "auto",
		});
		this.component = component;
		this.tui = tui;
		this.disposeComponent = disposeComponent ?? true;
		this.trimRules = trimRules ?? false;
		this.focusTarget =
			typeof syncFocus === "function" ? syncFocus : syncFocus === false ? undefined : () => component;
		this.seenInvalidation = tui.invalidationGeneration;
		this._focusable = focusable ?? typeof component.handleInput === "function";
		this.text = new TextRenderable(ctx, {
			width: "100%",
			wrapMode: "none",
			selectable: selectable ?? true,
			...(fg === undefined ? {} : { fg }),
			...(bg === undefined ? {} : { bg }),
		});
		this.add(this.text);
		tui.registerHost(component, this);
		this.onLifecyclePass = () => this.refresh();
	}

	/** Lines from the last component render (with escape sequences); up to date even for a host off screen. */
	get renderedLines(): readonly string[] {
		this.refreshIfStale();
		return this.lastLines;
	}

	/** Increments whenever the displayed lines change. */
	get version(): number {
		this.refreshIfStale();
		return this.contentVersion;
	}

	/** Cursor marker position from the last render, relative to the host. */
	get cursor(): { row: number; col: number } | undefined {
		return this.cursorPosition;
	}

	/** Plain text of the hosted lines (for tests and copy); up to date even for a host off screen. */
	get plainText(): string {
		this.refreshIfStale();
		return this.text.plainText;
	}

	/** Draw cell ranges with an overriding style (search matches). Pass undefined to clear. */
	setHighlights(highlights: LineHighlights | undefined): void {
		if (!highlights && !this.highlights) return;
		this.highlights = highlights;
		this.forceRender = true;
		this.requestRender();
	}

	/**
	 * Re-render the component now if its width or the facade render generation changed. A hidden or off-screen host
	 * leaves render requests (spinners, streaming) for when it is drawn or read again, or for the facade's next
	 * catch-up. A new width is kept for later while a burst of resizes settles, and by a host far out of view until a
	 * frame has time for it. Catching up goes over several frames, except above a view that does not follow its
	 * end, where rows added would move what is on screen. A theme change or a forced render is applied at once.
	 */
	refresh(): void {
		const width = Math.floor(this.width);
		if (width <= 0) return;
		const invalidation = this.tui.invalidationGeneration;
		if (invalidation !== this.seenInvalidation) {
			// `tui.invalidate()` (theme change): drop the component cache before rendering.
			this.seenInvalidation = invalidation;
			this.component.invalidate();
			this.forceRender = true;
		}
		const generation = this.tui.renderGeneration;
		if (!this.forceRender && this.renderedWidth > 0 && width !== this.renderedWidth) {
			if (this.tui.widthSettling) {
				// The settling burst asks for a frame when it is over.
				this.stale = true;
				return;
			}
			if (this.canWaitForLayout() && !this.tui.mayCatchUp()) {
				this.stale = true;
				this.requestRender();
				return;
			}
		} else if (!this.forceRender && width === this.renderedWidth) {
			if (generation === this.renderedGeneration && !this.ownRequest) {
				this.stale = false;
				return;
			}
			if (this.isOffScreen()) {
				if (!this.stale) {
					this.stale = true;
					this.staleAt = this.tui.catchUpGeneration;
				}
				// A hidden host is not in the layout: it only catches up when shown or read.
				if (!this.visible) return;
				if (this.staleAt === this.tui.catchUpGeneration) {
					this.tui.deferRender();
					return;
				}
				if (!this.aboveUnanchoredScreen() && !this.tui.mayCatchUp()) {
					this.requestRender();
					return;
				}
			}
		}
		this.renderComponent(width, generation);
	}

	/**
	 * Far enough out of view to lay out at a new width in a later frame: more than a screen below it, or more than a
	 * screen above it in a view that follows its end.
	 */
	private canWaitForLayout(): boolean {
		if (!this.visible) return true;
		const top = this.screenY;
		const screen = this._ctx.height;
		if (top >= 2 * screen) return true;
		if (top + this.height > -screen) return false;
		return !this.aboveUnanchoredScreen();
	}

	/** Above the screen in a scroll box that does not follow its end: a new height here moves what is on screen. */
	private aboveUnanchoredScreen(): boolean {
		if (this.screenY + this.height > 0) return false;
		for (let node = this.parent; node; node = node.parent) {
			if (!(node instanceof ScrollBoxRenderable)) continue;
			const end = Math.max(0, node.scrollHeight - node.viewport.height);
			return !(node.stickyScroll && node.scrollTop >= end - 1);
		}
		return false;
	}

	/** Hidden, or laid out last frame entirely outside the screen (scrolled out of a transcript view). */
	private isOffScreen(): boolean {
		if (this.renderedWidth <= 0) return false;
		if (!this.visible) return true;
		const top = this.screenY;
		return top + this.height <= 0 || top >= this._ctx.height;
	}

	private refreshIfStale(): void {
		const width = Math.floor(this.width);
		if (this.stale && width > 0) this.renderComponent(width, this.tui.renderGeneration);
	}

	private renderComponent(width: number, generation: number): void {
		const force = this.forceRender;
		this.forceRender = false;
		this.ownRequest = false;
		this.stale = false;
		this.renderedWidth = width;
		this.renderedGeneration = generation;
		const lines = this.component.render(width);
		if (!force && lines === this.lastLines) return;
		this.lastLines = lines;
		if (!force && sameLines(lines, this.shownLines)) return;
		this.shownLines = lines.slice();
		this.contentVersion++;
		const shown = this.trimRules ? trimRuleLines(lines) : lines;
		// Parse once: the same parse locates the cursor marker and styles the text.
		const parsed = parseAnsiLines(shown);
		this.cursorPosition = parsed.cursor;
		this.text.content = new StyledText(parsedLinesToChunks(parsed.lines, this.highlights));
	}

	/** Drawn again with a render request left for later (scrolled into view): render on the next frame. */
	protected override renderSelf(buffer: OptimizedBuffer, deltaTime: number): void {
		super.renderSelf(buffer, deltaTime);
		// Requests made during the render pass are dropped.
		if (this.stale && !this.isOffScreen()) process.nextTick(() => this.requestRender());
	}

	/**
	 * Re-render only this host on the next frame, without a facade-wide render request: a spinner tick in the
	 * status line must not make every transcript block re-render.
	 */
	requestOwnRender(): void {
		this.ownRequest = true;
		this.requestRender();
	}

	/** Drop cached output: the component re-renders on the next frame. */
	invalidateComponent(): void {
		this.component.invalidate();
		this.forceRender = true;
		this.requestRender();
	}

	protected override onResize(width: number, height: number): void {
		super.onResize(width, height);
		if (Math.floor(width) !== this.renderedWidth) {
			this.tui.noteWidthChange();
			// Resize runs during the render pass; render the new width on the next frame.
			process.nextTick(() => this.requestRender());
		}
	}

	override focus(): void {
		super.focus();
		if (this.focused && this.focusTarget) this.tui.syncFocus(this.focusTarget());
	}

	override blur(): void {
		super.blur();
		this.releaseFacadeFocus();
	}

	private releaseFacadeFocus(): void {
		if (!this.focusTarget) return;
		const focused = this.tui.getFocusedComponent();
		if (focused !== null && focused === this.focusTarget()) this.tui.syncFocus(null);
	}

	override handleKeyPress(key: KeyEvent): boolean {
		this.tui.feedInput(keyToSequence(key));
		return true;
	}

	override handlePaste(event: PasteEvent): void {
		event.preventDefault();
		const sequence = pasteToSequence(event);
		// Raw input listeners (extension `onTerminalInput`) see pastes too.
		const dispatch = this.tui.dispatchInput(sequence);
		if (dispatch.consumed) return;
		this.tui.feedInput(dispatch.data);
	}

	protected override destroySelf(): void {
		this.tui.unregisterHost(this.component, this);
		this.releaseFacadeFocus();
		if (this.disposeComponent) {
			const disposable = this.component as Component & { dispose?: () => void };
			disposable.dispose?.();
		}
		super.destroySelf();
	}
}
