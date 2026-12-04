import { getAgentDir, VERSION } from "@earendil-works/pi-coding-agent/config";
import type { SessionListProgress } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import {
	FirstTimeSetupComponent,
	type FirstTimeSetupResult,
} from "@earendil-works/pi-coding-agent/modes/interactive/components/first-time-setup";
import { SessionSelectorComponent } from "@earendil-works/pi-coding-agent/modes/interactive/components/session-selector";
import { setTheme } from "@earendil-works/pi-coding-agent/modes/interactive/theme/theme";
import { startStartupModelCatalogRefresh } from "@earendil-works/pi-coding-agent/modes/shared/model-catalog-startup";
import {
	changelogForDisplay,
	showStartupNotices,
	tmuxKeyboardWarning,
} from "@earendil-works/pi-coding-agent/modes/shared/startup-notices";
import type { Component } from "@earendil-works/pi-tui";
import { ComponentHostRenderable } from "../bridge/component-host.ts";
import { FacadeTui } from "../bridge/facade-tui.ts";
import { openDialog, showConfirmDialog, showInputDialog, showSelectDialog } from "../ui/dialogs.ts";
import type { UiEnvironment } from "../ui/environment.ts";
import type { CreateStartupUiHooks, ModeStartupFlow } from "./types.ts";

function startupFacade(env: UiEnvironment): FacadeTui {
	const tui = new FacadeTui({ size: () => ({ columns: env.renderer.width, rows: env.renderer.height }) });
	tui.bind({
		onRenderRequest: () => env.renderer.requestRender(),
		showOverlay: () => {
			throw new Error("Nested startup overlays are not supported");
		},
		hideTopOverlay: () => {},
		hasOverlay: () => false,
		onFocusRequest: () => {},
		onInvalidate: () => env.renderer.requestRender(),
	});
	tui.start();
	return tui;
}

function hostStartupComponent<T>(
	env: UiEnvironment,
	build: (done: (value: T | undefined) => void, tui: FacadeTui) => Component,
): Promise<T | undefined> {
	return openDialog<T>(
		env,
		(controller) => {
			const tui = startupFacade(env);
			const component = build((value) => controller.resolve(value), tui);
			const host = new ComponentHostRenderable(env.renderer, { component, tui, focusable: true });
			return { root: host, focusTarget: host, dispose: () => tui.stop() };
		},
		{ layout: { width: "90%", maxHeight: "90%" } },
	);
}

export const createStartupUiHooks: CreateStartupUiHooks = (host) => {
	let lastSettingsManager: SettingsManager | undefined;
	const environmentFor = async (settingsManager: SettingsManager): Promise<UiEnvironment> => {
		lastSettingsManager = settingsManager;
		return host.environment(settingsManager);
	};
	return {
		select: async (settingsManager, title, options) =>
			showSelectDialog(await environmentFor(settingsManager), {
				title,
				filter: true,
				items: options.map((option) => ({ value: option.value, label: option.label })),
			}),
		input: async (settingsManager, title, placeholder) =>
			showInputDialog(await environmentFor(settingsManager), { title, placeholder }),
		confirm: async (settingsManager, message) =>
			showConfirmDialog(await environmentFor(settingsManager), { title: "Confirm", message }),
		firstTimeSetup: async (settingsManager) => {
			const env = await environmentFor(settingsManager);
			const result = await hostStartupComponent<FirstTimeSetupResult>(
				env,
				(done) =>
					new FirstTimeSetupComponent({
						detectedTheme: settingsManager.getTheme() === "light" ? "light" : "dark",
						onThemePreview: (themeName) => {
							setTheme(themeName);
							env.renderer.requestRender();
						},
						onSubmit: (value) => done(value),
						onCancel: () => done(undefined),
					}),
			);
			if (result) {
				settingsManager.setTheme(result.theme);
				settingsManager.setEnableAnalytics(result.shareAnalytics);
				await settingsManager.flush();
			}
		},
		selectSession: async (currentLoader, allLoader, settingsManager) => {
			const env = await environmentFor(settingsManager);
			const current = (onProgress?: SessionListProgress, signal?: AbortSignal) => currentLoader(onProgress, signal);
			const all = (onProgress?: SessionListProgress, signal?: AbortSignal) => allLoader(onProgress, signal);
			const selected = await hostStartupComponent<string>(
				env,
				(done) =>
					new SessionSelectorComponent(
						current,
						all,
						(path) => done(path),
						() => done(undefined),
						() => done(undefined),
						() => env.renderer.requestRender(),
						{ showRenameHint: false },
						undefined,
					),
			);
			return selected ?? null;
		},
		showDeprecationWarnings: async (warnings) => {
			const settings = lastSettingsManager ?? SettingsManager.create(process.cwd(), getAgentDir());
			const env = await environmentFor(settings);
			await showConfirmDialog(env, { title: "Deprecation warnings", message: warnings.join("\n") });
		},
	};
};

export const MODE_STARTUP_FLOWS: readonly ModeStartupFlow[] = [
	{
		id: "startup-diagnostics",
		phase: "ready",
		run: (ctx, options) => showStartupNotices(ctx, options),
	},
	{
		id: "changelog",
		phase: "ready",
		run: (ctx) => {
			const changelog = changelogForDisplay(ctx.session);
			if (!changelog) return;
			if (ctx.settingsManager.getCollapseChangelog())
				ctx.showStatus(`Updated to v${VERSION}. Use /changelog to view full changelog.`);
			else ctx.transcript.appendMarkdown(changelog, { title: "What's New", bordered: true });
		},
	},
	{
		id: "model-auth-warning",
		phase: "run",
		run: (ctx) => {
			void ctx.maybeWarnAboutAnthropicSubscriptionAuth();
		},
	},
	{
		id: "tmux-keyboard-check",
		phase: "run",
		run: (ctx) => {
			void tmuxKeyboardWarning().then((warning) => {
				if (warning) ctx.showWarning(warning);
			});
		},
	},
	{
		id: "model-catalog-refresh",
		phase: "run",
		run: (ctx) => {
			void startStartupModelCatalogRefresh(ctx.session.modelRuntime, {
				warn: (message) => ctx.showWarning(message),
				refreshed: () => ctx.refreshChrome(),
			});
		},
	},
];
