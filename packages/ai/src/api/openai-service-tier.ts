import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses.js";
import type { Api, Usage } from "../types.ts";

// The pinned SDK predates the public API's `fast` alias. Codex uses `priority` on the wire.
export type OpenAIServiceTier = ResponseCreateParamsStreaming["service_tier"] | "fast";

/** Explicit API tiers take precedence over the portable Fast switch. */
export function openAIServiceTier(
	supported: boolean,
	options?: { serviceTier?: OpenAIServiceTier; fastMode?: boolean },
) {
	if (options?.serviceTier === "fast") return "priority";
	if (options?.serviceTier !== undefined) return options.serviceTier;
	if (!options?.fastMode) return undefined;
	if (!supported) throw new Error("Fast mode is not supported by this model");
	return "priority";
}

function speed(tier: string | null | undefined): Usage["requestedSpeed"] {
	if (tier === "fast" || tier === "priority") return "fast";
	if (tier === "flex") return "flex";
	return undefined;
}

/** Use the final payload, including sampling params and extensions, not merely the original options. */
export function recordOpenAISpeed(usage: Usage, api: Api, requested?: string | null, reported?: string | null): void {
	const requestedSpeed = speed(requested);
	if (requestedSpeed) usage.requestedSpeed = requestedSpeed;
	// Codex can echo `default` even on a paid tier. Keep pi's cost estimate without claiming confirmation.
	if (api === "openai-codex-responses" && requestedSpeed && reported === "default") return;
	if (reported === "default" || reported === "standard") usage.speed = "standard";
	else if (reported) usage.speed = speed(reported);
}
