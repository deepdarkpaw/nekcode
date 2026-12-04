/**
 * `/settings`: the settings selector. Saving settings, session changes and notices are shared; how a
 * changed display setting is applied to the screen is up to the frontend
 * ({@link CommandContext.applySettingsChange}).
 */

import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "../../../core/defaults.ts";
import { configureHttpDispatcher, formatHttpIdleTimeoutMs } from "../../../core/http-dispatcher.ts";
import { type SettingsConfig, SettingsSelectorComponent } from "../../interactive/components/settings-selector.ts";
import type { CommandContext, CommandSessionContext, CommandSettingsContext, SharedCommand } from "./context.ts";

/**
 * A saved setting that changes what is on screen. The frontend applies it; settings that only
 * affect later behavior pass `undefined`.
 */
export type SettingsEffect =
	| "autoCompact"
	| "showImages"
	| "imageWidthCells"
	| "skillCommands"
	| "thinkingLevel"
	| "theme"
	| "hideThinkingBlock"
	| "mermaid"
	| "cacheMissNotices"
	| "hardwareCursor"
	| "editorPaddingX"
	| "outputPad"
	| "autocompleteMaxVisible"
	| "clearOnShrink"
	| "tuiMode"
	| "fullscreenScrollbar"
	| "fullscreenCopyOnSelect";

export const settingsCommand: SharedCommand = {
	name: "settings",
	acceptsArgs: false,
	clearEditor: "after",
	run: (ctx) => showSettingsSelector(ctx),
};

type SettingsCommandContext = CommandSessionContext &
	CommandSettingsContext &
	Pick<CommandContext, "showSelector" | "showStatus" | "requestRender">;

function settingsConfig(ctx: SettingsCommandContext): SettingsConfig {
	const settings = ctx.settingsManager;
	const defaultProvider = settings.getDefaultProvider();
	const defaultModelId = settings.getDefaultModel();
	return {
		autoCompact: ctx.session.autoCompactionEnabled,
		defaultModel: defaultProvider && defaultModelId ? `${defaultProvider}/${defaultModelId}` : "not set",
		currentModel: ctx.session.model,
		availableDefaultModels: ctx.session.modelRuntime.getAvailableSnapshot(),
		showImages: settings.getShowImages(),
		imageWidthCells: settings.getImageWidthCells(),
		autoResizeImages: settings.getImageAutoResize(),
		blockImages: settings.getBlockImages(),
		enableSkillCommands: settings.getEnableSkillCommands(),
		steeringMode: ctx.session.steeringMode,
		followUpMode: ctx.session.followUpMode,
		transport: settings.getTransport(),
		httpIdleTimeoutMs: settings.getHttpIdleTimeoutMs(),
		cacheWarmingMode: settings.getCacheWarmingMode(),
		thinkingLevel: settings.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL,
		availableThinkingLevels: [...THINKING_LEVEL_OPTIONS],
		modelThinkingLevels: settings.getAllModelThinkingLevels(),
		currentTheme: ctx.theme.getThemeSelection() || "dark",
		terminalTheme: ctx.theme.getTerminalTheme(),
		availableThemes: ctx.theme.availableThemes(),
		hideThinkingBlock: ctx.getHideThinkingBlock(),
		mermaidRenderingMode: settings.getMermaidRenderingMode(),
		collapseChangelog: settings.getCollapseChangelog(),
		enableInstallTelemetry: settings.getEnableInstallTelemetry(),
		doubleEscapeAction: settings.getDoubleEscapeAction(),
		treeFilterMode: settings.getTreeFilterMode(),
		showHardwareCursor: settings.getShowHardwareCursor(),
		showCacheMissNotices: settings.getShowCacheMissNotices(),
		defaultProjectTrust: settings.getDefaultProjectTrust(),
		editorPaddingX: settings.getEditorPaddingX(),
		outputPad: settings.getOutputPad(),
		autocompleteMaxVisible: settings.getAutocompleteMaxVisible(),
		quietStartup: settings.getQuietStartup(),
		clearOnShrink: settings.getClearOnShrink(),
		showTerminalProgress: settings.getShowTerminalProgress(),
		tuiMode: ctx.getTuiMode(),
		fullscreenExitOutput: settings.getFullscreenExitOutput(),
		fullscreenScrollbar: settings.getFullscreenScrollbar(),
		fullscreenCopyOnSelect: settings.getFullscreenCopyOnSelect(),
		warnings: settings.getWarnings(),
	};
}

export function showSettingsSelector(ctx: SettingsCommandContext): void {
	const settings = ctx.settingsManager;
	const applied = (effect?: SettingsEffect) => ctx.applySettingsChange(effect);
	/** Apply a per-model thinking level change to the session when it is for the current model. */
	const isCurrentModel = (provider: string, modelId: string) =>
		ctx.session.model?.provider === provider && ctx.session.model.id === modelId;

	ctx.showSelector((done) => {
		let selector: SettingsSelectorComponent | undefined;
		selector = new SettingsSelectorComponent(settingsConfig(ctx), {
			onAutoCompactChange: (enabled) => {
				ctx.session.setAutoCompactionEnabled(enabled);
				applied("autoCompact");
			},
			onShowImagesChange: (enabled) => {
				settings.setShowImages(enabled);
				applied("showImages");
			},
			onImageWidthCellsChange: (width) => {
				settings.setImageWidthCells(width);
				applied("imageWidthCells");
			},
			onAutoResizeImagesChange: (enabled) => {
				settings.setImageAutoResize(enabled);
				applied();
			},
			onBlockImagesChange: (blocked) => {
				settings.setBlockImages(blocked);
				applied();
			},
			onEnableSkillCommandsChange: (enabled) => {
				settings.setEnableSkillCommands(enabled);
				applied("skillCommands");
			},
			onSteeringModeChange: (mode) => {
				ctx.session.setSteeringMode(mode);
				applied();
			},
			onFollowUpModeChange: (mode) => {
				ctx.session.setFollowUpMode(mode);
				applied();
			},
			onTransportChange: (transport) => {
				settings.setTransport(transport);
				ctx.session.agent.transport = transport;
				applied();
			},
			onHttpIdleTimeoutMsChange: (timeoutMs) => {
				settings.setHttpIdleTimeoutMs(timeoutMs);
				configureHttpDispatcher(timeoutMs);
				applied();
				ctx.showStatus(`HTTP idle timeout: ${formatHttpIdleTimeoutMs(timeoutMs)}`);
			},
			onCacheWarmingModeChange: (mode) => {
				ctx.session.setCacheWarmingMode(mode);
				applied();
				ctx.showStatus(`Cache warming: ${mode}`);
			},
			onModelThinkingLevelChange: (provider, modelId, level) => {
				settings.setModelThinkingLevel(provider, modelId, level);
				if (isCurrentModel(provider, modelId)) {
					ctx.session.setThinkingLevel(level);
					applied("thinkingLevel");
				} else {
					applied();
				}
			},
			onModelThinkingLevelRemove: (provider, modelId) => {
				settings.removeModelThinkingLevel(provider, modelId);
				// The current model falls back to the global default.
				if (isCurrentModel(provider, modelId)) {
					ctx.session.setThinkingLevel(settings.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL);
					applied("thinkingLevel");
				} else {
					applied();
				}
			},
			onThemeChange: (themeSetting) => {
				settings.setTheme(themeSetting);
				void ctx.theme.setThemeSetting(themeSetting);
				applied("theme");
			},
			onThemePreview: (themeName) => ctx.theme.preview(themeName),
			onHideThinkingBlockChange: (hidden) => {
				settings.setHideThinkingBlock(hidden);
				applied("hideThinkingBlock");
			},
			onMermaidRenderingModeChange: (mode) => {
				settings.setMermaidRenderingMode(mode);
				applied("mermaid");
			},
			onShowCacheMissNoticesChange: (shown) => {
				settings.setShowCacheMissNotices(shown);
				applied("cacheMissNotices");
			},
			onCollapseChangelogChange: (collapsed) => {
				settings.setCollapseChangelog(collapsed);
				applied();
			},
			onEnableInstallTelemetryChange: (enabled) => {
				settings.setEnableInstallTelemetry(enabled);
				applied();
			},
			onQuietStartupChange: (enabled) => {
				settings.setQuietStartup(enabled);
				applied();
			},
			onDefaultProjectTrustChange: (defaultProjectTrust) => {
				settings.setDefaultProjectTrust(defaultProjectTrust);
				applied();
			},
			onDoubleEscapeActionChange: (action) => {
				settings.setDoubleEscapeAction(action);
				applied();
			},
			onTreeFilterModeChange: (mode) => {
				settings.setTreeFilterMode(mode);
				applied();
			},
			onShowHardwareCursorChange: (enabled) => {
				settings.setShowHardwareCursor(enabled);
				applied("hardwareCursor");
			},
			onEditorPaddingXChange: (padding) => {
				settings.setEditorPaddingX(padding);
				applied("editorPaddingX");
			},
			onOutputPadChange: (padding) => {
				settings.setOutputPad(padding);
				applied("outputPad");
			},
			onAutocompleteMaxVisibleChange: (maxVisible) => {
				settings.setAutocompleteMaxVisible(maxVisible);
				applied("autocompleteMaxVisible");
			},
			onClearOnShrinkChange: (enabled) => {
				settings.setClearOnShrink(enabled);
				applied("clearOnShrink");
			},
			onShowTerminalProgressChange: (enabled) => {
				settings.setShowTerminalProgress(enabled);
				applied();
			},
			onTuiModeChange: (mode) => {
				// Switching is refused while pi-tui overlays are open.
				if (!ctx.switchTuiMode(mode)) {
					selector?.getSettingsList().updateValue("tui-mode", ctx.getTuiMode());
					ctx.showStatus("Close active overlays before changing TUI mode");
					return;
				}
				settings.setTuiMode(mode);
				applied("tuiMode");
				ctx.showStatus(`TUI mode: ${mode}`);
			},
			onFullscreenExitOutputChange: (output) => {
				settings.setFullscreenExitOutput(output);
				applied();
			},
			onFullscreenScrollbarChange: (mode) => {
				settings.setFullscreenScrollbar(mode);
				applied("fullscreenScrollbar");
			},
			onFullscreenCopyOnSelectChange: (enabled) => {
				settings.setFullscreenCopyOnSelect(enabled);
				applied("fullscreenCopyOnSelect");
			},
			onWarningsChange: (warnings) => {
				settings.setWarnings(warnings);
				applied();
			},
			onCancel: () => {
				done();
				ctx.requestRender();
			},
		});
		return { component: selector, focus: selector.getSettingsList() };
	});
}
