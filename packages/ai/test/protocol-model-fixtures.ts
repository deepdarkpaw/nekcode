import type { Model } from "../src/types.ts";

const limits = {
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 131072,
	maxTokens: 8192,
};

/** Protocol-only tests inject their transport; they do not need a currently listed model. */
export const mistralProtocolFixture: Model<"mistral-conversations"> = {
	...limits,
	provider: "mistral",
	api: "mistral-conversations",
	baseUrl: "https://mistral.example.invalid",
	id: "mistral-tool-fixture",
	name: "Mistral tool fixture",
	input: ["text"],
	reasoning: false,
};

/** Keep testing the historical K2.6 wire format even after OpenCode delists it. */
export const openCodeKimiFixture: Model<"openai-completions"> = {
	...limits,
	provider: "opencode",
	api: "openai-completions",
	baseUrl: "https://opencode.ai/inference/openai/v1",
	id: "kimi-k2.6",
	name: "Kimi K2.6 fixture",
	input: ["text", "image"],
	reasoning: true,
	compat: {
		thinkingFormat: "deepseek",
		supportsReasoningEffort: false,
		maxTokensField: "max_tokens",
		supportsLongCacheRetention: false,
	},
};
