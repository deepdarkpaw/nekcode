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

/** Historical protocol inputs: retiring a catalog entry must not retire its wire-format regressions. */
export const budgetSonnetFixture: Model<"anthropic-messages"> = {
	...limits,
	provider: "anthropic",
	api: "anthropic-messages",
	baseUrl: "https://anthropic.example.invalid",
	id: "claude-sonnet-4-5",
	name: "Budget-based Sonnet fixture",
	input: ["text", "image"],
	reasoning: true,
};

export const groqDefaultEffortFixture: Model<"openai-completions"> = {
	...limits,
	provider: "groq",
	api: "openai-completions",
	baseUrl: "https://groq.example.invalid/openai/v1",
	id: "qwen/qwen3.6-27b",
	name: "Groq default-effort fixture",
	input: ["text", "image"],
	reasoning: true,
	thinkingLevelMap: { off: "none", minimal: null, low: null, medium: null, high: "default", xhigh: null, max: null },
};

/** A custom compatible endpoint can explicitly select its thinking and token-limit wire formats. */
export const customThinkingProxyFixture: Model<"openai-completions"> = {
	...limits,
	provider: "test-proxy",
	api: "openai-completions",
	baseUrl: "https://proxy.example.invalid/v1",
	id: "reasoner",
	name: "Custom thinking proxy",
	input: ["text", "image"],
	reasoning: true,
	compat: {
		thinkingFormat: "deepseek",
		supportsReasoningEffort: false,
		maxTokensField: "max_tokens",
		supportsLongCacheRetention: false,
	},
};
