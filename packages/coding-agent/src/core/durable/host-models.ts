/**
 * The session host's `HookedModels`: every durable provider request goes through the extension
 * provider events (provider-hooks.ts), carries the session's process-local request options, starts
 * cache warming, and uses the agent's own stream function when it has one.
 */

import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model, ModelsSimpleStreamOptions, Transport } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import type { CacheWarmer } from "../cache-warmer.ts";
import type { ExtensionRunner } from "../extensions/runner.ts";
import type { ModelRuntime } from "../model-runtime.ts";
import type { SettingsManager } from "../settings-manager.ts";
import { HookedModels, isCustomStreamFunction } from "./models.ts";
import {
	cacheContextIsCurrent,
	emitProviderResponse,
	emitProviderStreamEvent,
	providerRequestSettings,
	transformProviderHeaders,
	transformProviderPayload,
} from "./provider-hooks.ts";

/** Session state the hooked models read at request time. Getters are re-read on every request. */
export interface HostModelsDeps {
	readonly modelRuntime: ModelRuntime;
	readonly settingsManager: SettingsManager;
	/** The current extension runner (replaced on reload). */
	extensionRunner(): ExtensionRunner;
	sessionId(): string;
	/** The agent's transport, set by the settings UI and SDK users. */
	transport(): Transport;
	cacheWarmer(): Partial<Pick<CacheWarmer, "start">> | undefined;
	agentState(): { readonly model: Model<Api>; readonly messages: readonly AgentMessage[] };
	agentStreamFunction(): StreamFn;
	/** Used when a provider exposes a request handler without a catalog entry. */
	readonly fallbackModel: Model<Api> | undefined;
}

export function createHostModels(deps: HostModelsDeps): HookedModels {
	const models = new HookedModels(deps.modelRuntime, {
		transformPayload: (payload) => transformProviderPayload(deps.extensionRunner(), payload),
		transformHeaders: (headers, model) =>
			transformProviderHeaders(deps.extensionRunner(), deps.settingsManager, model, headers),
		afterResponse: (response) => emitProviderResponse(deps.extensionRunner(), response),
		streamEvent: (data, model) => emitProviderStreamEvent(deps.extensionRunner(), data, model),
		requestOptions: (model): ModelsSimpleStreamOptions => ({
			sessionId: deps.sessionId(),
			// Pi's loop passed the agent's transport; the settings UI and SDK users set `agent.transport`.
			transport: deps.transport(),
			...providerRequestSettings(deps.settingsManager, model),
			...deps.settingsManager.getThinkingBudgets(),
		}),
		beforeStream: (model, context, options) => {
			const warmer = deps.cacheWarmer();
			if (warmer?.start === undefined) return;
			warmer.start({ model, context, options }, cacheContextIsCurrent(deps.agentState, model));
		},
	});
	models.setFallbackModel(deps.fallbackModel);
	// An Agent built with its own streamFn streamed every request through it in pi; requests keep doing so.
	models.setStreamFunction(() => {
		const streamFn = deps.agentStreamFunction();
		return isCustomStreamFunction(streamFn, streamSimple) ? streamFn : undefined;
	});
	return models;
}
