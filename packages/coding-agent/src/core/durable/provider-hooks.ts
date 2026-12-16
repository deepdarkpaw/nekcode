import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model, ProviderHeaders, ProviderResponse } from "@earendil-works/pi-ai";
import type { ExtensionRunner } from "../extensions/runner.ts";
import { mergeProviderAttributionHeaders } from "../provider-attribution.ts";
import type { SettingsManager } from "../settings-manager.ts";

/**
 * Provider-request mappings shared by the session host (`AgentSession`'s hooked models) and the SDK's stream function.
 * Each entry point keeps its own defaults and override order; these only map settings and extension events.
 */

/** Model preferences, timeouts and retries. Read at dispatch so model switches need no state synchronization. */
export function providerRequestSettings(
	settings: SettingsManager,
	model: Model<Api>,
): {
	fastMode: boolean;
	timeoutMs: number;
	websocketConnectTimeoutMs: number | undefined;
	maxRetries: number | undefined;
	maxRetryDelayMs: number;
} {
	const retry = settings.getProviderRetrySettings();
	const idleTimeoutMs = settings.getHttpIdleTimeoutMs();
	return {
		fastMode: settings.getModelFastMode(model),
		timeoutMs: retry.timeoutMs ?? (idleTimeoutMs === 0 ? 2147483647 : idleTimeoutMs),
		websocketConnectTimeoutMs: settings.getWebSocketConnectTimeoutMs(),
		maxRetries: retry.maxRetries,
		maxRetryDelayMs: retry.maxRetryDelayMs,
	};
}

/** `before_provider_request`: the payload extensions return, or the payload itself when none listens. */
export async function transformProviderPayload(
	runner: ExtensionRunner | undefined,
	payload: unknown,
): Promise<unknown> {
	return runner?.hasHandlers("before_provider_request") ? runner.emitBeforeProviderRequest(payload) : payload;
}

/** Provider attribution headers, then `before_provider_headers`. */
export async function transformProviderHeaders(
	runner: ExtensionRunner | undefined,
	settings: SettingsManager,
	model: Model<Api>,
	headers: ProviderHeaders | undefined,
): Promise<ProviderHeaders> {
	const attributed = mergeProviderAttributionHeaders(model, settings, headers) ?? {};
	return runner?.hasHandlers("before_provider_headers") ? runner.emitBeforeProviderHeaders(attributed) : attributed;
}

/** `after_provider_response`. */
export async function emitProviderResponse(
	runner: ExtensionRunner | undefined,
	response: ProviderResponse,
): Promise<void> {
	if (!runner?.hasHandlers("after_provider_response")) return;
	await runner.emit({ type: "after_provider_response", status: response.status, headers: response.headers });
}

/** `provider_stream_event`. */
export async function emitProviderStreamEvent(
	runner: ExtensionRunner | undefined,
	data: unknown,
	model: Model<Api>,
): Promise<void> {
	if (!runner?.hasHandlers("provider_stream_event")) return;
	await runner.emit({
		type: "provider_stream_event",
		provider: model.provider,
		api: model.api,
		model: model.id,
		data,
	});
}

/**
 * For cache warming: whether a request made now still matches the agent later, that is the same model and the
 * messages it was sent with still leading the agent's messages.
 */
export function cacheContextIsCurrent(
	state: () => { readonly model: Model<Api>; readonly messages: readonly AgentMessage[] },
	model: Model<Api>,
): () => boolean {
	const messages = state().messages;
	return () => {
		const current = state();
		return (
			current.model.provider === model.provider &&
			current.model.id === model.id &&
			messages.length <= current.messages.length &&
			messages.every((message, index) => current.messages[index] === message)
		);
	};
}
