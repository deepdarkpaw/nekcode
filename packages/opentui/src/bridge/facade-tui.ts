/**
 * A real pi-tui `TUI` for components and extensions hosted inside OpenTUI.
 *
 * Extension factories receive a `tui` (`ctx.ui.custom`, `setWidget`, `setHeader`, `setFooter`,
 * `setEditorComponent`) and call `requestRender`, `showOverlay`, `setFocus`, `terminal.columns`, and
 * so on. This facade is a pi-tui `TuiMainScreen` on a `VirtualTerminal`: it never draws. Its render
 * requests, overlays, focus changes, and invalidation are forwarded to the OpenTUI host through
 * `FacadeTuiHooks`.
 *
 * Keyboard input for pi-tui components goes through `feedInput`, which runs pi-tui's own input
 * pipeline (debug key, overlay focus repair, key-release filtering) and delivers the sequence to
 * the focused pi-tui component, exactly as a real terminal would.
 */

import {
	type Component,
	type OverlayHandle,
	type OverlayOptions,
	type TuiInputListener,
	TuiMainScreen,
	type TuiStopOptions,
} from "@earendil-works/pi-tui";
import { type RawInputDispatch, runRawInputListeners } from "./input.ts";
import { type TerminalSize, VirtualTerminal, type VirtualTerminalOptions } from "./virtual-terminal.ts";

export interface FacadeTuiHooks {
	/** A component or extension requested a repaint. */
	onRenderRequest(): void;
	/** Show a pi-tui component as an overlay in the OpenTUI overlay layer. */
	showOverlay(component: Component, options: OverlayOptions | undefined): OverlayHandle;
	/** Hide the topmost pi-tui overlay. */
	hideTopOverlay(): void;
	/** Whether any pi-tui overlay is visible. */
	hasOverlay(): boolean;
	/** A component asked for focus (`tui.setFocus`). The host focuses the renderable that hosts it. */
	onFocusRequest(component: Component | null): void;
	/** `tui.invalidate()` (theme changes): every hosted component must re-render from scratch. */
	onInvalidate(): void;
}

const NOOP_HOOKS: FacadeTuiHooks = {
	onRenderRequest: () => {},
	showOverlay: () => {
		throw new Error("The OpenTUI overlay layer is not ready");
	},
	hideTopOverlay: () => {},
	hasOverlay: () => false,
	onFocusRequest: () => {},
	onInvalidate: () => {},
};

export interface FacadeTuiOptions extends Omit<VirtualTerminalOptions, "size"> {
	size: () => TerminalSize;
	showHardwareCursor?: boolean;
	/** Longest a host scrolled out of view leaves render requests unanswered (see `deferRender`). Default 500 ms. */
	deferredRenderLimitMs?: number;
	/** How long each frame lets hosts out of view catch up (see `mayCatchUp`). Default 12 ms. */
	catchUpBudgetMs?: number;
}

const DEFERRED_RENDER_LIMIT_MS = 500;
const CATCH_UP_BUDGET_MS = 12;
/** Width changes this close together are one burst (dragging a window edge); hosts lay out once it settles. */
const RESIZE_SETTLE_MS = 100;
/** Longest a burst of resizes defers its layout. */
const RESIZE_MAX_WAIT_MS = 500;

/** What a host registers so focus requests can find the renderable that shows a component. */
export interface FacadeHost {
	focus(): void;
	readonly isDestroyed: boolean;
}

export class FacadeTui extends TuiMainScreen {
	readonly virtualTerminal: VirtualTerminal;
	private hooks: FacadeTuiHooks = NOOP_HOOKS;
	private readonly listeners = new Set<TuiInputListener>();
	private readonly hosts = new Map<Component, FacadeHost>();
	private generation = 0;
	private invalidations = 0;
	private catchUps = 0;
	private catchUpTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly deferredRenderLimitMs: number;
	private readonly catchUpBudgetMs: number;
	/** End of this frame's time for hosts out of view; undefined until a host asks in a frame. */
	private catchUpEnd: number | undefined;
	private seenColumns: number | undefined;
	private settlingWidth = false;
	private widthBurstStart: number | undefined;
	private widthSettleUntil = 0;
	private widthTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: FacadeTuiOptions) {
		const terminal = new VirtualTerminal(options);
		super(terminal, options.showHardwareCursor ?? false);
		this.virtualTerminal = terminal;
		this.deferredRenderLimitMs = options.deferredRenderLimitMs ?? DEFERRED_RENDER_LIMIT_MS;
		this.catchUpBudgetMs = options.catchUpBudgetMs ?? CATCH_UP_BUDGET_MS;
	}

	/** Connect the facade to the OpenTUI host. */
	bind(hooks: FacadeTuiHooks): void {
		this.hooks = hooks;
	}

	/** Increments on every render request; hosts re-render their component when it changes. */
	get renderGeneration(): number {
		return this.generation;
	}

	/** Increments on every `invalidate()`; hosts invalidate their component when it changes. */
	get invalidationGeneration(): number {
		return this.invalidations;
	}

	/** Increments when hosts that left render requests for later must catch up (see `deferRender`). */
	get catchUpGeneration(): number {
		return this.catchUps;
	}

	/**
	 * A host out of view left a render request for later. Spinners and streaming request renders many times a
	 * second; a long transcript would re-render every block for each. Within the limit, hosts catch up all at once,
	 * so the heights of blocks out of view, and the scroll positions that depend on them, are never long out of date.
	 */
	deferRender(): void {
		if (this.catchUpTimer) return;
		this.catchUpTimer = setTimeout(() => {
			this.catchUpTimer = undefined;
			this.catchUps++;
			this.hooks.onRenderRequest();
		}, this.deferredRenderLimitMs);
	}

	/**
	 * Whether a host out of view may lay out now. Each frame gives hosts out of view a few milliseconds, and at least
	 * one host, so a long transcript lays out over several frames instead of stalling one; a host refused asks for
	 * the next frame.
	 */
	mayCatchUp(): boolean {
		if (this.catchUpEnd === undefined) {
			this.catchUpEnd = performance.now() + this.catchUpBudgetMs;
			// A frame's lifecycle pass runs in one go: the next frame starts a new budget.
			queueMicrotask(() => {
				this.catchUpEnd = undefined;
			});
			return true;
		}
		return performance.now() < this.catchUpEnd;
	}

	/**
	 * A host saw a new width. The first terminal resize in a while lays out at once; resizes right after it are a burst
	 * (dragging a window edge), during which hosts keep their lines (`widthSettling`) until the burst has been quiet
	 * for 100 ms, or for at most 500 ms. Every host of one resize reports it; the terminal width counts it once.
	 */
	noteWidthChange(): void {
		const columns = this.virtualTerminal.columns;
		if (columns === this.seenColumns) return;
		const first = this.seenColumns === undefined;
		this.seenColumns = columns;
		// The first layout is no resize.
		if (first) return;
		const now = performance.now();
		if (!this.settlingWidth && now >= this.widthSettleUntil) {
			this.widthSettleUntil = now + RESIZE_SETTLE_MS;
			return;
		}
		this.settlingWidth = true;
		this.widthBurstStart ??= now;
		clearTimeout(this.widthTimer);
		const wait = Math.min(RESIZE_SETTLE_MS, this.widthBurstStart + RESIZE_MAX_WAIT_MS - now);
		this.widthTimer = setTimeout(() => this.settleWidth(), Math.max(0, wait));
	}

	/** A burst of resizes is settling: hosts keep their lines, which the text view crops or pads to the new width. */
	get widthSettling(): boolean {
		return this.settlingWidth;
	}

	private settleWidth(): void {
		this.widthTimer = undefined;
		this.widthBurstStart = undefined;
		this.settlingWidth = false;
		this.widthSettleUntil = performance.now() + RESIZE_SETTLE_MS;
		this.hooks.onRenderRequest();
	}

	override stop(options?: TuiStopOptions): void {
		clearTimeout(this.catchUpTimer);
		this.catchUpTimer = undefined;
		clearTimeout(this.widthTimer);
		this.widthTimer = undefined;
		this.settlingWidth = false;
		super.stop(options);
	}

	protected override doRender(): void {
		this.generation++;
		this.hooks.onRenderRequest();
	}

	override showOverlay(component: Component, options?: OverlayOptions): OverlayHandle {
		return this.hooks.showOverlay(component, options);
	}

	override hideOverlay(): void {
		this.hooks.hideTopOverlay();
	}

	override hasOverlay(): boolean {
		return this.hooks.hasOverlay();
	}

	override get hasOverlayEntries(): boolean {
		return this.hooks.hasOverlay();
	}

	override setFocus(component: Component | null): void {
		super.setFocus(component);
		this.hooks.onFocusRequest(component);
	}

	/** Record focus moved by the host (OpenTUI focus), without asking the host to move it again. */
	syncFocus(component: Component | null): void {
		super.setFocus(component);
	}

	override invalidate(): void {
		super.invalidate();
		this.invalidations++;
		this.generation++;
		this.hooks.onInvalidate();
	}

	override addInputListener(listener: TuiInputListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	override removeInputListener(listener: TuiInputListener): void {
		this.listeners.delete(listener);
	}

	/** Run `addInputListener` listeners on raw input. */
	dispatchInput(data: string): RawInputDispatch {
		return runRawInputListeners(this.listeners, data);
	}

	get inputListenerCount(): number {
		return this.listeners.size;
	}

	/** Deliver a key or paste sequence to the focused pi-tui component (pi-tui input pipeline). */
	feedInput(data: string): void {
		this.virtualTerminal.feedInput(data);
	}

	/** Register the renderable that shows `component`. */
	registerHost(component: Component, host: FacadeHost): void {
		this.hosts.set(component, host);
	}

	unregisterHost(component: Component, host: FacadeHost): void {
		if (this.hosts.get(component) === host) this.hosts.delete(component);
	}

	/** The renderable that shows `component` directly, if any. */
	hostFor(component: Component): FacadeHost | undefined {
		const host = this.hosts.get(component);
		return host && !host.isDestroyed ? host : undefined;
	}
}
