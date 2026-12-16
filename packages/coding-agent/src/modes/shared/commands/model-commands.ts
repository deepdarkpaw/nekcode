/**
 * Model and project commands: /model, /thinking, /fast, /scoped-models and /trust.
 * The behavior is the built-in TUI's; both frontends register these definitions.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Api, type Model, supportsFastMode } from "@earendil-works/pi-ai";
import { type AutocompleteItem, fuzzyFilter } from "@earendil-works/pi-tui";
import { APP_NAME } from "../../../config.ts";
import { DEFAULT_THINKING_LEVEL } from "../../../core/defaults.ts";
import { findExactModelReferenceMatch, resolveModelScopeFromModels } from "../../../core/model-resolver.ts";
import { ProjectTrustStore } from "../../../core/trust-manager.ts";
import { ModelSelectorComponent } from "../../interactive/components/model-selector.ts";
import { ScopedModelsSelectorComponent } from "../../interactive/components/scoped-models-selector.ts";
import { ThinkingSelectorComponent } from "../../interactive/components/thinking-selector.ts";
import { TrustSelectorComponent } from "../../interactive/components/trust-selector.ts";
import { refreshModelCatalogs } from "../../interactive/model-catalog-refresh.ts";
import { getModelSearchText } from "../../interactive/model-search.ts";
import type {
	CommandContext,
	CommandDialogContext,
	CommandSessionContext,
	CommandSettingsContext,
	CommandTranscriptContext,
	SharedCommand,
} from "./context.ts";

/** How long /model and /scoped-models wait for a catalog refresh before using cached models. */
const MODEL_REFRESH_TIMEOUT_MS = 15_000;

const modelId = (model: Model<Api>): string => `${model.provider}/${model.id}`;

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// --- /model ----------------------------------------------------------------------------------------

/** `/model [search]`: switch to an exact match, or open the model selector filtered by the search. */
export const modelCommand: SharedCommand = {
	name: "model",
	acceptsArgs: true,
	clearEditor: "before",
	run: async (ctx, { args }) => {
		if (!args) {
			showModelSelector(ctx);
			return;
		}

		const model = await findExactModelMatch(ctx, args);
		if (model) {
			try {
				await ctx.session.setModel(model, { persist: false });
				ctx.refreshChrome();
				ctx.showStatus(`Model: ${model.id}`);
				void ctx.maybeWarnAboutAnthropicSubscriptionAuth(model);
			} catch (error) {
				ctx.showError(errorText(error));
			}
			return;
		}

		showModelSelector(ctx, args);
	},
};

/** Exact match among scoped or cached models; without scoped models, refresh the catalogs once. */
export async function findExactModelMatch(
	ctx: Pick<CommandContext, "session" | "showStatus" | "showWarning">,
	searchTerm: string,
): Promise<Model<Api> | undefined> {
	const session = ctx.session;
	const cachedModels =
		session.scopedModels.length > 0
			? session.scopedModels.map((scoped) => scoped.model)
			: [...session.modelRuntime.getAvailableSnapshot()];
	const cachedMatch = findExactModelReferenceMatch(searchTerm, cachedModels);
	if (cachedMatch || session.scopedModels.length > 0) return cachedMatch;

	ctx.showStatus("Refreshing model catalogs…");
	const controller = new AbortController();
	let timedOut = false;
	const timeout = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, MODEL_REFRESH_TIMEOUT_MS);
	try {
		const result = await refreshModelCatalogs(session.modelRuntime, controller.signal);
		if (result.aborted && timedOut) {
			ctx.showWarning("Model refresh timed out; searching cached models.");
		} else if (result.errors.size > 0) {
			ctx.showWarning(`Could not refresh ${[...result.errors.keys()].join(", ")}; searching cached models.`);
		}
	} catch (error) {
		ctx.showWarning(
			timedOut
				? "Model refresh timed out; searching cached models."
				: `Could not refresh model catalogs: ${errorText(error)}`,
		);
	} finally {
		clearTimeout(timeout);
	}
	return findExactModelReferenceMatch(searchTerm, [...session.modelRuntime.getAvailableSnapshot()]);
}

/** The model selector; "save as default" also switches the current model. */
export function showModelSelector(
	ctx: CommandSessionContext & CommandTranscriptContext & CommandDialogContext & CommandSettingsContext,
	initialSearchInput?: string,
): void {
	ctx.showSelector((done) => {
		const selectModel = async (model: Model<Api>, persist: boolean) => {
			try {
				await ctx.session.setModel(model, { persist });
				ctx.refreshChrome();
				done();
				ctx.showStatus(persist ? `Default model: ${model.provider}/${model.id}` : `Model: ${model.id}`);
				void ctx.maybeWarnAboutAnthropicSubscriptionAuth(model);
			} catch (error) {
				done();
				ctx.showError(errorText(error));
			}
		};
		const defaultProvider = ctx.settingsManager.getDefaultProvider();
		const defaultModel = ctx.settingsManager.getDefaultModel();
		const selector = new ModelSelectorComponent(
			ctx.tui,
			ctx.session.model,
			ctx.session.modelRuntime,
			ctx.session.scopedModels,
			(model) => selectModel(model, false),
			() => {
				done();
				ctx.requestRender();
			},
			initialSearchInput,
			(model) => selectModel(model, true),
			defaultProvider && defaultModel ? { provider: defaultProvider, id: defaultModel } : undefined,
		);
		return { component: selector, focus: selector, dispose: () => selector.dispose() };
	});
}

// --- /thinking -------------------------------------------------------------------------------------

/** `/thinking [level]`: set a level (case-insensitive), or open the thinking selector. */
export const thinkingCommand: SharedCommand = {
	name: "thinking",
	acceptsArgs: true,
	clearEditor: "before",
	run: (ctx, { args }) => {
		const availableLevels = ctx.session.getAvailableThinkingLevels();
		if (!args) {
			showThinkingSelector(ctx);
			return;
		}

		const normalized = args.trim().toLowerCase();
		const level = availableLevels.find((candidate) => candidate.toLowerCase() === normalized);
		if (!level) {
			ctx.showError(`Unknown thinking level "${args}". Available levels: ${availableLevels.join(", ")}.`);
			return;
		}

		selectThinkingLevel(ctx, level, false);
	},
};

function selectThinkingLevel(ctx: CommandContext, level: ThinkingLevel, persist: boolean): void {
	try {
		ctx.session.setThinkingLevel(level, { persist });
		ctx.refreshChrome();
		ctx.showStatus(persist ? `Default thinking level: ${level}` : `Thinking level: ${level}`);
	} catch (error) {
		ctx.showError(errorText(error));
	}
}

/** The thinking selector; "save as default" also switches the current level. */
function showThinkingSelector(ctx: CommandContext): void {
	ctx.showSelector((done) => {
		const selectLevel = (level: ThinkingLevel, persist: boolean) => {
			selectThinkingLevel(ctx, level, persist);
			done();
		};
		const selector = new ThinkingSelectorComponent(
			ctx.session.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
			ctx.session.getAvailableThinkingLevels(),
			(level) => selectLevel(level, false),
			() => {
				done();
				ctx.requestRender();
			},
			(level) => selectLevel(level, true),
			ctx.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL,
		);
		return { component: selector, focus: selector };
	});
}

// --- /fast -----------------------------------------------------------------------------------------

const FAST_ARGS = ["on", "off", "status"];

export function fastArgumentCompletions(prefix: string): AutocompleteItem[] | null {
	const matches = fuzzyFilter(FAST_ARGS, prefix, (arg) => arg);
	return matches.length ? matches.map((value) => ({ value, label: value })) : null;
}

/** `/fast` toggles the model preference. Only the provider can confirm the speed of a response. */
export const fastCommand: SharedCommand = {
	name: "fast",
	acceptsArgs: true,
	clearEditor: "before",
	run: (ctx, { args }) => {
		const { session } = ctx;
		const model = session.model;
		if (!model) return ctx.showError("No model selected");
		const action = args?.trim().toLowerCase();
		if (action && !FAST_ARGS.includes(action)) return ctx.showError("Usage: /fast [on|off|status]");
		if (action === "status") {
			const state = !supportsFastMode(model) ? "unsupported" : session.fastMode ? "on" : "off";
			const usage = session.lastModelUsage;
			const last = usage
				? `Last request: ${usage.requestedSpeed ?? "default"}; server: ${usage.speed ?? "unconfirmed"}.`
				: "No response yet for this model.";
			ctx.showStatus(`Fast mode: ${state} for ${modelId(model)}. ${last}`);
			return;
		}
		try {
			const enabled = action ? action === "on" : !session.fastMode;
			session.setFastMode(enabled);
			ctx.refreshChrome();
			ctx.showStatus(
				`Fast mode: ${enabled ? "on" : "off"} for ${modelId(model)}.${enabled ? " Premium rates may apply." : ""}`,
			);
		} catch (error) {
			ctx.showError(errorText(error));
		}
	},
};

// --- /scoped-models --------------------------------------------------------------------------------

/** `/scoped-models`: choose the models that model cycling uses, optionally saving them to settings. */
export const scopedModelsCommand: SharedCommand = {
	name: "scoped-models",
	acceptsArgs: false,
	clearEditor: "before",
	run: (ctx) => showScopedModelsSelector(ctx),
};

export function showScopedModelsSelector(
	ctx: Pick<
		CommandContext,
		"session" | "settingsManager" | "refreshChrome" | "showSelector" | "showStatus" | "requestRender"
	>,
): void {
	const session = ctx.session;
	let availableModels = [...session.modelRuntime.getAvailableSnapshot()];
	let availableModelIds = new Set(availableModels.map(modelId));
	const configuredPatterns = ctx.settingsManager.getEnabledModels();
	const sessionScopedModels = session.scopedModels;
	const configuredEnabledIds = (models: readonly Model<Api>[]): string[] | null => {
		if (!configuredPatterns?.length) return null;
		const resolved = resolveModelScopeFromModels(configuredPatterns, models);
		const ids = resolved.scopedModels.map((scoped) => modelId(scoped.model));
		for (const diagnostic of resolved.diagnostics) {
			if (diagnostic.code === "no-match" && !ids.includes(diagnostic.pattern)) ids.push(diagnostic.pattern);
		}
		return ids;
	};

	let currentEnabledIds =
		sessionScopedModels.length > 0
			? sessionScopedModels.map((scoped) => modelId(scoped.model))
			: configuredEnabledIds(availableModels);
	let selectionChanged = false;

	const updateSessionModels = (enabledIds: string[] | null): void => {
		currentEnabledIds = enabledIds === null ? null : [...enabledIds];
		const hasEnabledAvailableModel = enabledIds?.some((id) => availableModelIds.has(id)) ?? false;
		const allAvailableModelsEnabled =
			enabledIds !== null && [...availableModelIds].every((id) => enabledIds.includes(id));
		if (enabledIds && hasEnabledAvailableModel && !allAvailableModelsEnabled) {
			const newScopedModels = resolveModelScopeFromModels(enabledIds, availableModels).scopedModels;
			session.setScopedModels(
				newScopedModels.map((scoped) => ({ model: scoped.model, thinkingLevel: scoped.thinkingLevel })),
			);
		} else {
			session.setScopedModels([]);
		}
		ctx.refreshChrome();
	};

	ctx.showSelector((done) => {
		let disposed = false;
		let timedOut = false;
		const controller = new AbortController();
		const timeout = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, MODEL_REFRESH_TIMEOUT_MS);
		const selector = new ScopedModelsSelectorComponent(
			{
				allModels: availableModels,
				enabledModelIds: currentEnabledIds,
				refreshStatus: "Refreshing model catalogs…",
			},
			{
				onChange: (enabledIds) => {
					selectionChanged = true;
					updateSessionModels(enabledIds);
				},
				onPersist: (enabledIds) => {
					const allEnabled =
						enabledIds !== null &&
						enabledIds.length === availableModels.length &&
						enabledIds.every((id) => availableModelIds.has(id));
					const newPatterns = enabledIds === null || allEnabled ? undefined : enabledIds;
					ctx.settingsManager.setEnabledModels(newPatterns ? [...newPatterns] : undefined);
					ctx.showStatus("Model selection saved to settings");
				},
				onCancel: () => {
					done();
					ctx.requestRender();
				},
			},
		);
		void refreshModelCatalogs(session.modelRuntime, controller.signal)
			.then((result) => {
				if (disposed) return;
				availableModels = [...session.modelRuntime.getAvailableSnapshot()];
				availableModelIds = new Set(availableModels.map(modelId));
				if (!selectionChanged && sessionScopedModels.length === 0) {
					currentEnabledIds = configuredEnabledIds(availableModels);
					selector.updateModels(availableModels, currentEnabledIds);
				} else {
					selector.updateModels(availableModels);
				}
				if (currentEnabledIds !== null) updateSessionModels(currentEnabledIds);
				if (result.aborted && timedOut) {
					selector.setRefreshStatus("Model refresh timed out; showing cached models.", "warning");
				} else if (result.errors.size > 0) {
					selector.setRefreshStatus(
						`Could not refresh ${[...result.errors.keys()].join(", ")}; showing cached models.`,
						"warning",
					);
				} else {
					selector.setRefreshStatus("Model catalogs refreshed.", "success");
				}
				ctx.requestRender();
			})
			.catch((error: unknown) => {
				if (disposed) return;
				selector.setRefreshStatus(
					timedOut
						? "Model refresh timed out; showing cached models."
						: `Could not refresh model catalogs: ${errorText(error)}`,
					"warning",
				);
				ctx.requestRender();
			})
			.finally(() => clearTimeout(timeout));
		return {
			component: selector,
			focus: selector,
			dispose: () => {
				disposed = true;
				clearTimeout(timeout);
				controller.abort();
			},
		};
	});
}

// --- /trust ----------------------------------------------------------------------------------------

/** `/trust`: save a trust decision for the current project (applies after restart). */
export const trustCommand: SharedCommand = {
	name: "trust",
	acceptsArgs: false,
	clearEditor: "after",
	run: (ctx) => {
		const cwd = ctx.session.sessionManager.getCwd();
		const trustStore = new ProjectTrustStore(ctx.runtimeHost.services.agentDir);
		const savedDecision = trustStore.getEntry(cwd);
		ctx.showSelector((done) => {
			const selector = new TrustSelectorComponent({
				cwd,
				savedDecision,
				projectTrusted: ctx.settingsManager.isProjectTrusted(),
				onSelect: (selection) => {
					trustStore.setMany(selection.updates);
					done();
					ctx.showStatus(
						`Saved trust decision: ${selection.trusted ? "trusted" : "untrusted"}. Restart ${APP_NAME} for this to take effect.`,
					);
				},
				onCancel: () => {
					done();
					ctx.requestRender();
				},
			});
			return { component: selector, focus: selector };
		});
	},
};

/** `/model` argument completions: scoped models, else every available model; null when nothing matches. */
export function modelArgumentCompletions(
	ctx: Pick<CommandContext, "session">,
	prefix: string,
): AutocompleteItem[] | null {
	const models =
		ctx.session.scopedModels.length > 0
			? ctx.session.scopedModels.map((entry) => entry.model)
			: ctx.session.modelRuntime.getAvailableSnapshot();
	const matches = fuzzyFilter([...models], prefix, (model) => getModelSearchText(model));
	if (matches.length === 0) return null;
	return matches.map((model) => ({
		value: `${model.provider}/${model.id}`,
		label: model.id,
		description: model.provider,
	}));
}

/** `/thinking` argument completions: the levels the current model supports; null when nothing matches. */
export function thinkingArgumentCompletions(
	ctx: Pick<CommandContext, "session">,
	prefix: string,
): AutocompleteItem[] | null {
	const matches = fuzzyFilter(ctx.session.getAvailableThinkingLevels(), prefix, (level) => level);
	if (matches.length === 0) return null;
	return matches.map((level) => ({ value: level, label: level }));
}

/** The thinking-level cycle key. */
export function cycleThinkingLevel(ctx: Pick<CommandContext, "session" | "showStatus" | "refreshChrome">): void {
	const level = ctx.session.cycleThinkingLevel();
	if (level === undefined) {
		ctx.showStatus("Current model does not support thinking");
		return;
	}
	ctx.refreshChrome();
	ctx.showStatus(`Thinking level: ${level}`);
}

/** The model cycle keys: the next or previous scoped (else available) model. */
export async function cycleModel(
	ctx: Pick<
		CommandContext,
		"session" | "showStatus" | "showError" | "refreshChrome" | "maybeWarnAboutAnthropicSubscriptionAuth"
	>,
	direction: "forward" | "backward",
): Promise<void> {
	try {
		const result = await ctx.session.cycleModel(direction);
		if (result === undefined) {
			ctx.showStatus(ctx.session.scopedModels.length > 0 ? "Only one model in scope" : "Only one model available");
			return;
		}
		ctx.refreshChrome();
		const thinking =
			result.model.reasoning && result.thinkingLevel !== "off" ? ` (thinking: ${result.thinkingLevel})` : "";
		ctx.showStatus(`Switched to ${result.model.name || result.model.id}${thinking}`);
		void ctx.maybeWarnAboutAnthropicSubscriptionAuth(result.model);
	} catch (error) {
		ctx.showError(error instanceof Error ? error.message : String(error));
	}
}
