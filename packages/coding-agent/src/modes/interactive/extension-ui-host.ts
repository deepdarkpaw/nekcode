/**
 * Extension UI in the built-in TUI: dialogs in the editor slot (stacked, newest shown), custom
 * components and overlays, widgets above and below the editor, header and footer replacements,
 * terminal input listeners, and the {@link ExtensionUIContext} extensions receive. The bookkeeping
 * shared with OpenTUI is in `modes/shared/extension-ui.ts`; this module places it in pi-tui
 * containers.
 */

import type { Component, Container, EditorComponent, OverlayHandle, OverlayOptions, TUI } from "@earendil-works/pi-tui";
import { Text } from "@earendil-works/pi-tui";
import type {
	AutocompleteProviderFactory,
	EditorFactory,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	ProjectTrustContext,
} from "../../core/extensions/index.ts";
import type { FooterDataProvider, ReadonlyFooterDataProvider } from "../../core/footer-data-provider.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import {
	addTerminalInputListener,
	cancelPendingDialogs,
	clearExtensionWidgets,
	clearTerminalInputListeners,
	createExtensionUIContext,
	createExtensionWidgetSlots,
	openPendingDialog,
	type PendingDialogStack,
	pushPendingDialog,
	rebindTerminalInputListeners,
	removePendingDialog,
	renderExtensionWidgets,
	replaceFooter,
	replaceHeader,
	setExtensionWidget,
	type TerminalInputSubscription,
} from "../shared/extension-ui.ts";
import { ExtensionEditorComponent } from "./components/extension-editor.ts";
import { ExtensionInputComponent } from "./components/extension-input.ts";
import { ExtensionSelectorComponent } from "./components/extension-selector.ts";
import type { FooterComponent } from "./components/footer.ts";
import type { StatusSlot } from "./status-slot.ts";
import { type Theme, theme } from "./theme/theme.ts";
import type { InteractiveThemeController } from "./theme/theme-controller.ts";

type Disposable = Component & { dispose?(): void };
type WidgetContent = string[] | ((tui: TUI, thm: Theme) => Disposable) | undefined;
type FooterFactory = ((tui: TUI, thm: Theme, footerData: ReadonlyFooterDataProvider) => Disposable) | undefined;

/** What the extension UI uses from the mode. Getters for what changes (editor, settings, header). */
export interface ExtensionUIHost {
	readonly ui: TUI;
	readonly keybindings: KeybindingsManager;
	readonly themeController: InteractiveThemeController;
	readonly status: StatusSlot;
	readonly editorContainer: Container;
	readonly chat: Container;
	readonly headerContainer: Container;
	readonly footerContainer: Container;
	readonly footer: FooterComponent;
	readonly footerDataProvider: FooterDataProvider;
	readonly widgetsAbove: Container;
	readonly widgetsBelow: Container;
	settingsManager(): SettingsManager;
	editor(): EditorComponent;
	/** The built-in header; undefined before the TUI is initialized. */
	builtInHeader(): Component | undefined;
	toolsExpanded(): boolean;
	setToolsExpanded(expanded: boolean): void;
	/** Close a selector shown in the editor slot (a dialog opening replaces it). */
	disposeActiveSelector(): void;
	showStatus(message: string): void;
	showWarning(message: string): void;
	showError(message: string): void;
	/** Footer status from an extension (the mode handles signals such as plan mode). */
	setStatus(key: string, text: string | undefined): void;
	addAutocompleteProvider(factory: AutocompleteProviderFactory): void;
	setEditorComponent(factory: EditorFactory | undefined): void;
	getEditorComponent(): EditorFactory | undefined;
}

export class InteractiveExtensionUI {
	/** Dialogs in the editor slot, oldest first; the last one is shown. */
	readonly dialogs: PendingDialogStack = [];
	private readonly terminalInputs = new Set<TerminalInputSubscription>();
	private readonly widgets = createExtensionWidgetSlots();
	private customFooter: Disposable | undefined;
	private customHeader: Disposable | undefined;
	private readonly host: ExtensionUIHost;

	constructor(host: ExtensionUIHost) {
		this.host = host;
	}

	/** The header on screen: an extension's, else the built-in one. */
	activeHeader(): Component | undefined {
		return this.customHeader ?? this.host.builtInHeader();
	}

	/** Undo extension UI: settle dialogs, hide overlays, drop listeners, restore header, footer and widgets. */
	reset(): void {
		cancelPendingDialogs(this.dialogs);
		this.host.ui.hideOverlay();
		this.clearTerminalInputListeners();
		this.setFooter(undefined);
		this.setHeader(undefined);
		clearExtensionWidgets(this.widgets);
		this.renderWidgets();
	}

	setWidget(key: string, content: WidgetContent, options?: ExtensionWidgetOptions): void {
		setExtensionWidget(this.widgets, key, content, options?.placement, this.host.ui);
		this.renderWidgets();
	}

	/** Render all extension widgets to the widget containers. */
	renderWidgets(): void {
		renderExtensionWidgets(this.widgets, this.host.widgetsAbove, this.host.widgetsBelow);
		this.host.ui.requestRender();
	}

	/** Set a custom footer component, or restore the built-in footer. */
	setFooter(factory: FooterFactory): void {
		const custom = factory?.(this.host.ui, theme, this.host.footerDataProvider);
		this.customFooter = replaceFooter(this.host.footerContainer, this.host.footer, this.customFooter, custom);
		this.host.ui.requestRender();
	}

	/** Set a custom header component, or restore the built-in header. */
	setHeader(factory: ((tui: TUI, thm: Theme) => Disposable) | undefined): void {
		// The header may not exist yet when called during early initialization.
		const builtIn = this.host.builtInHeader();
		if (!builtIn) return;
		const custom = factory?.(this.host.ui, theme);
		this.customHeader = replaceHeader(
			this.host.headerContainer,
			builtIn,
			this.customHeader,
			custom,
			this.host.toolsExpanded(),
		);
		this.host.ui.requestRender();
	}

	private addTerminalInputListener(
		handler: (data: string) => { consume?: boolean; data?: string } | undefined,
	): () => void {
		return addTerminalInputListener(
			this.terminalInputs,
			(listener) => this.host.ui.addInputListener(listener),
			handler,
		);
	}

	/** Move extension terminal input listeners to the current TUI (after a TUI mode switch). */
	rebindTerminalInputListeners(): void {
		rebindTerminalInputListeners(this.terminalInputs, (listener) => this.host.ui.addInputListener(listener));
	}

	clearTerminalInputListeners(): void {
		clearTerminalInputListeners(this.terminalInputs);
	}

	createProjectTrustContext(cwd: string): ProjectTrustContext {
		const ui = this.createContext();
		return {
			cwd,
			mode: "tui",
			hasUI: true,
			ui: { select: ui.select, confirm: ui.confirm, input: ui.input, notify: ui.notify },
		};
	}

	createContext(): ExtensionUIContext {
		const host = this.host;
		return createExtensionUIContext({
			settingsManager: host.settingsManager(),
			themeSwitcher: host.themeController,
			select: (title, options, opts) => this.select(title, options, opts),
			confirm: (title, message, opts) => this.confirm(title, message, opts),
			input: (title, placeholder, opts) => this.input(title, placeholder, opts),
			editor: (title, prefill) => this.editor(title, prefill),
			custom: (factory, options) => this.custom(factory, options),
			showStatus: (message) => host.showStatus(message),
			showWarning: (message) => host.showWarning(message),
			showError: (message) => host.showError(message),
			addTerminalInputListener: (handler) => this.addTerminalInputListener(handler),
			setStatus: (key, text) => host.setStatus(key, text),
			setWorkingMessage: (message) => host.status.setWorkingMessage(message),
			setWorkingVisible: (visible) => host.status.setWorkingVisible(visible),
			setWorkingIndicator: (options) => host.status.setWorkingIndicator(options),
			setHiddenThinkingLabel: (label) => host.status.setHiddenThinkingLabel(label),
			setWidget: (key: string, content: unknown, options?: ExtensionWidgetOptions) =>
				this.setWidget(key, content as WidgetContent, options),
			setFooter: (factory) => this.setFooter(factory),
			setHeader: (factory) => this.setHeader(factory),
			setTitle: (title) => host.ui.terminal.setTitle(title),
			currentEditor: () => host.editor(),
			addAutocompleteProvider: (factory) => host.addAutocompleteProvider(factory),
			setEditorComponent: (factory) => host.setEditorComponent(factory),
			getEditorComponent: () => host.getEditorComponent(),
			getToolsExpanded: () => host.toolsExpanded(),
			setToolsExpanded: (expanded) => host.setToolsExpanded(expanded),
		});
	}

	/** Each dialog owns its completion; closing a hidden one never dismisses the visible sibling. */
	pushDialog(component: Disposable, cancel: () => void): void {
		pushPendingDialog(
			this.dialogs,
			{ component, cancel },
			() => this.showTopDialog(),
			() => this.host.disposeActiveSelector(),
		);
	}

	removeDialog(component: Component): void {
		removePendingDialog(this.dialogs, component, () => this.showTopDialog());
	}

	/** Show and focus whatever owns the editor slot: the newest dialog, else the editor. */
	showTopDialog(): void {
		const component = this.dialogs.at(-1)?.component ?? this.host.editor();
		this.host.editorContainer.clear();
		this.host.editorContainer.addChild(component);
		this.host.ui.setFocus(component);
		this.host.ui.requestRender();
	}

	/** Open a dialog in the editor slot; it settles with its value, or undefined when cancelled or aborted. */
	showDialog<T>(
		create: (finish: (value: T | undefined) => void) => Disposable,
		signal?: AbortSignal,
	): Promise<T | undefined> {
		return openPendingDialog<T>(
			this.dialogs,
			create,
			() => this.showTopDialog(),
			signal,
			() => this.host.disposeActiveSelector(),
		);
	}

	select(title: string, options: string[], opts?: ExtensionUIDialogOptions): Promise<string | undefined> {
		return this.showDialog<string>(
			(finish) =>
				new ExtensionSelectorComponent(title, options, finish, () => finish(undefined), {
					tui: this.host.ui,
					timeout: opts?.timeout,
					onToggleToolsExpanded: () => this.host.setToolsExpanded(!this.host.toolsExpanded()),
				}),
			opts?.signal,
		);
	}

	async confirm(title: string, message: string, opts?: ExtensionUIDialogOptions): Promise<boolean> {
		return (await this.select(`${title}\n${message}`, ["Yes", "No"], opts)) === "Yes";
	}

	input(title: string, placeholder?: string, opts?: ExtensionUIDialogOptions): Promise<string | undefined> {
		return this.showDialog<string>(
			(finish) =>
				new ExtensionInputComponent(title, placeholder, finish, () => finish(undefined), {
					tui: this.host.ui,
					timeout: opts?.timeout,
				}),
			opts?.signal,
		);
	}

	/** A multi-line editor (with external-editor support). */
	editor(title: string, prefill?: string): Promise<string | undefined> {
		return this.showDialog<string>(
			(finish) =>
				new ExtensionEditorComponent(
					this.host.ui,
					this.host.keybindings,
					title,
					prefill,
					finish,
					() => finish(undefined),
					undefined,
					this.host.settingsManager().getExternalEditorCommand(),
				),
		);
	}

	/** Show a custom component with keyboard focus. Overlay mode renders on top of existing content. */
	async custom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => Disposable | Promise<Disposable>,
		options?: {
			overlay?: boolean;
			overlayOptions?: OverlayOptions | (() => OverlayOptions);
			onHandle?: (handle: OverlayHandle) => void;
		},
	): Promise<T> {
		const ui = this.host.ui;
		const savedText = this.host.editor().getText();
		const isOverlay = options?.overlay ?? false;

		let component: Disposable | undefined;
		const restoreEditor = () => {
			if (component) this.removeDialog(component);
			this.host.editor().setText(savedText);
			ui.requestRender();
		};

		return new Promise((resolve, reject) => {
			let closed = false;

			const close = (result: T) => {
				if (closed) return;
				closed = true;
				if (isOverlay) ui.hideOverlay();
				else restoreEditor();
				resolve(result);
				try {
					component?.dispose?.();
				} catch {
					/* ignore dispose errors */
				}
			};

			Promise.resolve(factory(ui, theme, this.host.keybindings, close))
				.then((c) => {
					if (closed) {
						c.dispose?.();
						return;
					}
					component = c;
					if (isOverlay) {
						// Overlay options are static or computed; otherwise use the component's width.
						const resolveOptions = (): OverlayOptions | undefined => {
							if (options?.overlayOptions) {
								return typeof options.overlayOptions === "function"
									? options.overlayOptions()
									: options.overlayOptions;
							}
							const w = (component as { width?: number }).width;
							return w ? { width: w } : undefined;
						};
						const handle = ui.showOverlay(component, resolveOptions());
						options?.onHandle?.(handle);
					} else {
						this.pushDialog(c, () => close(undefined as T));
					}
				})
				.catch((err) => {
					if (closed) return;
					if (!isOverlay) restoreEditor();
					reject(err);
				});
		});
	}

	/** An extension error in the transcript, with its stack (first line skipped) dimmed. */
	showExtensionError(extensionPath: string, error: string, stack?: string): void {
		this.host.chat.addChild(new Text(theme.fg("error", `Extension "${extensionPath}" error: ${error}`), 1, 0));
		if (stack) {
			const stackLines = stack
				.split("\n")
				.slice(1)
				.map((line) => theme.fg("dim", `  ${line.trim()}`))
				.join("\n");
			if (stackLines) this.host.chat.addChild(new Text(stackLines, 1, 0));
		}
		this.host.ui.requestRender();
	}
}
