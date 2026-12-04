/**
 * Extension UI shared by the built-in TUI and OpenTUI: the `ExtensionUIContext` builder and the
 * pieces of extension chrome whose rules must not drift between frontends — the pending dialog
 * stack, widgets above/below the editor, custom header/footer swaps, terminal input listeners and
 * custom editor adoption. Where a component is placed (editor slot, overlay, region) stays in
 * each mode; these helpers only own the bookkeeping and the rules.
 */

import { type Component, Container, Spacer, Text } from "@earendil-works/pi-tui";
import type { AutocompleteProviderFactory, EditorFactory, ExtensionUIContext } from "../../core/extensions/index.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import type { CustomEditor } from "../interactive/components/custom-editor.ts";
import { getAvailableThemesWithPaths, getThemeByName, Theme, theme } from "../interactive/theme/theme.ts";
import { isExpandable } from "./expandable-text.ts";

/** A component an extension created; the mode disposes it when it is replaced or removed. */
export type DisposableComponent = Component & { dispose?(): void };

// --- ExtensionUIContext builder ------------------------------------------------------------------

/** The editor the extension text APIs act on (the custom editor when one is set). */
interface ExtensionTextEditor {
	handleInput(data: string): void;
	setText(text: string): void;
	getText(): string;
	getExpandedText?(): string;
}

/** Theme switching behind `ctx.ui.setTheme`. */
interface ExtensionThemeSwitcher {
	setThemeInstance(theme: Theme): { success: boolean; error?: string };
	setThemeName(name: string): { success: boolean; error?: string };
}

/**
 * What a frontend provides for `ctx.ui`. Dialog presentation, widgets, header/footer, custom
 * components and the working indicator are placed by the frontend; the builder owns the mapping
 * and the shared rules (notify levels, paste as bracketed paste, theme persistence, autocomplete
 * wrapper registration).
 */
export interface ExtensionUIHost {
	readonly settingsManager: SettingsManager;
	readonly themeSwitcher: ExtensionThemeSwitcher;
	select: ExtensionUIContext["select"];
	confirm: ExtensionUIContext["confirm"];
	input: ExtensionUIContext["input"];
	editor: ExtensionUIContext["editor"];
	custom: ExtensionUIContext["custom"];
	showStatus(message: string): void;
	showWarning(message: string): void;
	showError(message: string): void;
	addTerminalInputListener: ExtensionUIContext["onTerminalInput"];
	setStatus: ExtensionUIContext["setStatus"];
	/** Store the working message and show it on a visible working indicator (default when undefined). */
	setWorkingMessage(message: string | undefined): void;
	setWorkingVisible: ExtensionUIContext["setWorkingVisible"];
	setWorkingIndicator: ExtensionUIContext["setWorkingIndicator"];
	setHiddenThinkingLabel: ExtensionUIContext["setHiddenThinkingLabel"];
	setWidget: ExtensionUIContext["setWidget"];
	setFooter: ExtensionUIContext["setFooter"];
	setHeader: ExtensionUIContext["setHeader"];
	setTitle(title: string): void;
	/** The prompt editor in use (the extension's custom editor when one is set). */
	currentEditor(): ExtensionTextEditor;
	/** Register an autocomplete wrapper and rebuild the editor's provider. */
	addAutocompleteProvider(factory: AutocompleteProviderFactory): void;
	setEditorComponent(factory: EditorFactory | undefined): void;
	getEditorComponent(): EditorFactory | undefined;
	getToolsExpanded(): boolean;
	setToolsExpanded(expanded: boolean): void;
}

/** Build `ctx.ui` for extensions on top of a frontend's {@link ExtensionUIHost}. */
export function createExtensionUIContext(host: ExtensionUIHost): ExtensionUIContext {
	return {
		select: (title, options, opts) => host.select(title, options, opts),
		confirm: (title, message, opts) => host.confirm(title, message, opts),
		input: (title, placeholder, opts) => host.input(title, placeholder, opts),
		notify: (message, type) => {
			if (type === "error") host.showError(message);
			else if (type === "warning") host.showWarning(message);
			else host.showStatus(message);
		},
		onTerminalInput: (handler) => host.addTerminalInputListener(handler),
		setStatus: (key, text) => host.setStatus(key, text),
		setWorkingMessage: (message) => host.setWorkingMessage(message),
		setWorkingVisible: (visible) => host.setWorkingVisible(visible),
		setWorkingIndicator: (options) => host.setWorkingIndicator(options),
		setHiddenThinkingLabel: (label) => host.setHiddenThinkingLabel(label),
		// Overloaded and generic members are passed through as they are; host members must not use `this`.
		setWidget: host.setWidget,
		setFooter: (factory) => host.setFooter(factory),
		setHeader: (factory) => host.setHeader(factory),
		setTitle: (title) => host.setTitle(title),
		custom: host.custom,
		pasteToEditor: (text) => host.currentEditor().handleInput(`\x1b[200~${text}\x1b[201~`),
		setEditorText: (text) => host.currentEditor().setText(text),
		getEditorText: () => {
			const editor = host.currentEditor();
			return editor.getExpandedText?.() ?? editor.getText();
		},
		editor: (title, prefill) => host.editor(title, prefill),
		addAutocompleteProvider: (factory) => host.addAutocompleteProvider(factory),
		setEditorComponent: (factory) => host.setEditorComponent(factory),
		getEditorComponent: () => host.getEditorComponent(),
		get theme() {
			return theme;
		},
		getAllThemes: () => getAvailableThemesWithPaths(),
		getTheme: (name) => getThemeByName(name),
		setTheme: (themeOrName) => {
			if (themeOrName instanceof Theme) return host.themeSwitcher.setThemeInstance(themeOrName);
			const result = host.themeSwitcher.setThemeName(themeOrName);
			if (result.success && host.settingsManager.getTheme() !== themeOrName) {
				host.settingsManager.setTheme(themeOrName);
			}
			return result;
		},
		getToolsExpanded: () => host.getToolsExpanded(),
		setToolsExpanded: (expanded) => host.setToolsExpanded(expanded),
	};
}

// --- Pending dialog stack ------------------------------------------------------------------------

/** A pending extension dialog: its component and how to settle it as cancelled. */
export interface PendingDialog {
	readonly component: DisposableComponent;
	cancel(): void;
}

/**
 * Pending dialogs, newest last; the newest is the visible one. Each dialog owns its completion:
 * closing a hidden dialog never settles or hides the visible sibling.
 */
export type PendingDialogStack = PendingDialog[];

/**
 * Open a dialog on the stack. Resolves once: with the dialog's answer, or `undefined` when
 * cancelled, when `signal` aborts, or when the whole stack is cancelled. Late answers are ignored
 * and the component is disposed exactly once. `showTop` places the newest dialog (or the editor
 * when none is left) in the frontend.
 */
export function openPendingDialog<T>(
	stack: PendingDialogStack,
	create: (finish: (value: T | undefined) => void) => DisposableComponent,
	showTop: () => void,
	signal?: AbortSignal,
	beforePush?: () => void,
): Promise<T | undefined> {
	if (signal?.aborted) return Promise.resolve(undefined);
	return new Promise((resolve) => {
		let component: DisposableComponent | undefined;
		let settled = false;
		const finish = (value: T | undefined) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", cancel);
			if (component) {
				removePendingDialog(stack, component, showTop);
				component.dispose?.();
			}
			resolve(value);
		};
		const cancel = () => finish(undefined);
		component = create(finish);
		if (settled) {
			component.dispose?.();
			return;
		}
		if (signal?.aborted) {
			cancel();
			return;
		}
		signal?.addEventListener("abort", cancel, { once: true });
		pushPendingDialog(stack, { component, cancel }, showTop, beforePush);
	});
}

/** Push a dialog and show it (`beforePush` closes whatever else holds the slot, like a selector). */
export function pushPendingDialog(
	stack: PendingDialogStack,
	dialog: PendingDialog,
	showTop: () => void,
	beforePush?: () => void,
): void {
	beforePush?.();
	stack.push(dialog);
	showTop();
}

/** Remove a dialog; only removing the visible (newest) one changes what is shown. */
export function removePendingDialog(stack: PendingDialogStack, component: Component, showTop: () => void): void {
	const index = stack.findIndex((dialog) => dialog.component === component);
	if (index < 0) return;
	stack.splice(index, 1);
	if (index === stack.length) showTop();
}

/** Settle every pending dialog as cancelled (UI reset before a session switch or reload). */
export function cancelPendingDialogs(stack: PendingDialogStack): void {
	for (const dialog of [...stack]) dialog.cancel();
}

// --- Widgets -------------------------------------------------------------------------------------

/** Maximum lines of a string-array widget; longer ones are truncated with a note. */
export const MAX_WIDGET_LINES = 10;

/** Extension widgets by key, above and below the editor. */
export interface ExtensionWidgetSlots {
	readonly above: Map<string, DisposableComponent>;
	readonly below: Map<string, DisposableComponent>;
}

export function createExtensionWidgetSlots(): ExtensionWidgetSlots {
	return { above: new Map(), below: new Map() };
}

/**
 * Set or remove (`content` undefined) the widget `key`. A key lives in one placement only: setting
 * it disposes the previous component wherever it was. String arrays become text lines.
 */
export function setExtensionWidget<TTui>(
	slots: ExtensionWidgetSlots,
	key: string,
	content: string[] | ((tui: TTui, thm: Theme) => DisposableComponent) | undefined,
	placement: "aboveEditor" | "belowEditor" | undefined,
	tui: TTui,
): void {
	for (const widgets of [slots.above, slots.below]) {
		widgets.get(key)?.dispose?.();
		widgets.delete(key);
	}
	if (content === undefined) return;

	let component: DisposableComponent;
	if (Array.isArray(content)) {
		const container = new Container();
		for (const line of content.slice(0, MAX_WIDGET_LINES)) container.addChild(new Text(line, 1, 0));
		if (content.length > MAX_WIDGET_LINES) {
			container.addChild(new Text(theme.fg("muted", "... (widget truncated)"), 1, 0));
		}
		component = container;
	} else {
		component = content(tui, theme);
	}
	(placement === "belowEditor" ? slots.below : slots.above).set(key, component);
}

/** Dispose and remove every widget. */
export function clearExtensionWidgets(slots: ExtensionWidgetSlots): void {
	for (const widget of slots.above.values()) widget.dispose?.();
	for (const widget of slots.below.values()) widget.dispose?.();
	slots.above.clear();
	slots.below.clear();
}

/**
 * Fill the widget containers. Above the editor: a spacer, then the widgets (only the spacer when
 * empty, so the gap above the editor stays). Below the editor: the widgets, without spacers.
 */
export function renderExtensionWidgets(slots: ExtensionWidgetSlots, above: Container, below: Container): void {
	above.clear();
	above.addChild(new Spacer(1));
	for (const component of slots.above.values()) above.addChild(component);
	below.clear();
	for (const component of slots.below.values()) below.addChild(component);
}

// --- Header and footer ---------------------------------------------------------------------------

/**
 * Put `custom` (or the built-in header when undefined) in place of the current header inside
 * `container`, disposing the previous custom header. A custom header that cannot find the current
 * one goes first. Expandable headers follow the tool output expansion.
 */
export function replaceHeader(
	container: Container,
	builtIn: DisposableComponent,
	previousCustom: DisposableComponent | undefined,
	custom: DisposableComponent | undefined,
	toolsExpanded: boolean,
): DisposableComponent | undefined {
	previousCustom?.dispose?.();
	const index = container.children.indexOf(previousCustom ?? builtIn);
	const next = custom ?? builtIn;
	if (isExpandable(next)) next.setExpanded(toolsExpanded);
	if (index !== -1) container.children[index] = next;
	else if (custom) container.children.unshift(custom);
	return custom;
}

/** Put `custom` (or the built-in footer when undefined) in `container`, disposing the previous custom footer. */
export function replaceFooter(
	container: Container,
	builtIn: Component,
	previousCustom: DisposableComponent | undefined,
	custom: DisposableComponent | undefined,
): DisposableComponent | undefined {
	previousCustom?.dispose?.();
	container.clear();
	container.addChild(custom ?? builtIn);
	return custom;
}

// --- Terminal input listeners --------------------------------------------------------------------

type TerminalInputHandler = Parameters<ExtensionUIContext["onTerminalInput"]>[0];

/** An extension terminal input listener and how to detach it from the current TUI. */
export interface TerminalInputSubscription {
	readonly handler: TerminalInputHandler;
	unsubscribe: () => void;
}

/** Subscribe `handler` through `attach` (the TUI's `addInputListener`); the result unsubscribes. */
export function addTerminalInputListener(
	subscriptions: Set<TerminalInputSubscription>,
	attach: (handler: TerminalInputHandler) => () => void,
	handler: TerminalInputHandler,
): () => void {
	const subscription: TerminalInputSubscription = { handler, unsubscribe: attach(handler) };
	subscriptions.add(subscription);
	return () => {
		subscription.unsubscribe();
		subscriptions.delete(subscription);
	};
}

/** Move every listener to a new TUI (after the TUI instance is replaced, e.g. a TUI mode switch). */
export function rebindTerminalInputListeners(
	subscriptions: Set<TerminalInputSubscription>,
	attach: (handler: TerminalInputHandler) => () => void,
): void {
	for (const subscription of subscriptions) {
		subscription.unsubscribe();
		subscription.unsubscribe = attach(subscription.handler);
	}
}

/** Detach and forget every listener (UI reset). */
export function clearTerminalInputListeners(subscriptions: Set<TerminalInputSubscription>): void {
	for (const subscription of subscriptions) subscription.unsubscribe();
	subscriptions.clear();
}

// --- Custom editor -------------------------------------------------------------------------------

/** The default prompt editor's parts a custom editor inherits. */
type DefaultEditorHandlers = Pick<
	CustomEditor,
	| "onSubmit"
	| "onChange"
	| "onEscape"
	| "onCtrlD"
	| "onPasteImage"
	| "onExtensionShortcut"
	| "actionHandlers"
	| "borderColor"
	| "getPaddingX"
	| "getAutocompleteMaxVisible"
>;

/**
 * Wire an extension's editor like the default one: submit/change callbacks, text, border, padding,
 * autocomplete. Editors that extend CustomEditor (detected by an `actionHandlers` map, since
 * `instanceof` fails across module copies) also get the app keys — escape, Ctrl+D, image paste,
 * extension shortcuts and every action handler — unless they set their own.
 */
export function adoptExtensionEditor(
	editor: ReturnType<EditorFactory>,
	defaultEditor: DefaultEditorHandlers,
	text: string,
	autocompleteProvider: Parameters<NonNullable<ReturnType<EditorFactory>["setAutocompleteProvider"]>>[0] | undefined,
): void {
	editor.onSubmit = defaultEditor.onSubmit;
	editor.onChange = defaultEditor.onChange;
	editor.setText(text);
	if (editor.borderColor !== undefined) editor.borderColor = defaultEditor.borderColor;
	editor.setPaddingX?.(defaultEditor.getPaddingX());
	editor.setAutocompleteMaxVisible?.(defaultEditor.getAutocompleteMaxVisible());
	if (editor.setAutocompleteProvider && autocompleteProvider) editor.setAutocompleteProvider(autocompleteProvider);

	const custom = editor as unknown as Record<string, unknown>;
	if ("actionHandlers" in custom && custom.actionHandlers instanceof Map) {
		custom.onEscape ??= () => defaultEditor.onEscape?.();
		custom.onCtrlD ??= () => defaultEditor.onCtrlD?.();
		custom.onPasteImage ??= () => defaultEditor.onPasteImage?.();
		custom.onExtensionShortcut ??= (data: string) => defaultEditor.onExtensionShortcut?.(data);
		for (const [action, handler] of defaultEditor.actionHandlers) {
			(custom.actionHandlers as Map<string, () => void>).set(action, handler);
		}
	}
}
