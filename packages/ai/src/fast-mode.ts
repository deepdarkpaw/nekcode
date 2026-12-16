import type { Api, Model, Usage } from "./types.ts";

// https://developers.openai.com/api/docs/pricing — Fast/standard ratios, not absolute token prices.
const OPENAI_FAST_RATES = new Map([
	["gpt-4o", 1.7],
	["gpt-4o-mini", 5 / 3],
	["gpt-4.1", 1.75],
	["gpt-4.1-mini", 1.75],
	["gpt-5.1", 2],
	["gpt-5.2", 2],
	["gpt-5.4", 2],
	["gpt-5.4-mini", 2],
	["gpt-5.5", 2.5],
	["gpt-5.6-luna", 2],
	["gpt-5.6-sol", 2],
	["gpt-5.6-terra", 2],
	["gpt-6-astra", 2],
	["gpt-6-luna", 2],
	["gpt-6-sol", 2],
	["gpt-6.1-sol", 2],
	["gpt-6.1-terra", 2],
	["gpt-6.2-astra", 2],
	["gpt-6.2-sol", 2],
	["gpt-6.3-astra", 2],
]);
// https://platform.claude.com/docs/en/build-with-claude/fast-mode
const CLAUDE_FAST = new Set(["claude-opus-5", "claude-opus-5-5", "claude-fable-5-2", "claude-mythos-5-2"]);

/** Ignore gateway namespaces and dated snapshots, but leave the actual request model unchanged. */
function baseId(id: string): string {
	return id
		.slice(id.lastIndexOf("/") + 1)
		.toLowerCase()
		.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, "");
}

/** Whether the adapter can request Fast for this model. Entitlement is decided by the server. */
export function supportsFastMode(model: Model<Api>): boolean {
	const override = model.compat && "supportsFastMode" in model.compat ? model.compat.supportsFastMode : undefined;
	const id = baseId(model.id);
	switch (model.api) {
		case "openai-codex-responses":
		case "openai-responses":
		case "openai-completions":
			return override ?? OPENAI_FAST_RATES.has(id);
		case "anthropic-messages":
			return override ?? CLAUDE_FAST.has(id);
		default:
			return false;
	}
}

/** Only the original Opus 5 preview needs a beta header. */
export function needsFastModeBeta(modelId: string): boolean {
	return baseId(modelId) === "claude-opus-5";
}

/** Apply the premium only once, to the same rates as normal usage (including cache and context tiers). */
export function speedCostMultiplier(modelId: string, usage: Usage): number {
	switch (usage.speed ?? usage.requestedSpeed) {
		case "fast":
			return OPENAI_FAST_RATES.get(baseId(modelId)) ?? 2;
		case "flex":
			return 0.5;
		default:
			return 1;
	}
}
