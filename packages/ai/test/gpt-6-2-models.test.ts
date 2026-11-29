import { describe, expect, it } from "vitest";
import { getModel, getSupportedThinkingLevels } from "../src/compat.ts";

const GPT_62_MODEL_IDS = ["gpt-6.2-sol", "gpt-6.2-astra"] as const;

describe("GPT-6.2 model metadata", () => {
	it.each(GPT_62_MODEL_IDS)("serves %s from OpenAI and the Codex backend with an 800K window", (modelId) => {
		for (const provider of ["openai", "openai-codex"] as const) {
			expect(getModel(provider, modelId)).toMatchObject({
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 800_000,
				maxTokens: 128_000,
			});
		}
	});

	it.each(GPT_62_MODEL_IDS)("mirrors %s for Azure OpenAI Responses with the same window", (modelId) => {
		expect(getModel("azure-openai-responses", modelId)).toMatchObject({
			api: "azure-openai-responses",
			contextWindow: 800_000,
			maxTokens: 128_000,
		});
	});

	it.each([
		["gpt-6.2-sol", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
		["gpt-6.2-astra", { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }],
	] as const)("keeps official pricing and the 272k long-context tier for %s", (modelId, cost) => {
		for (const provider of ["openai", "openai-codex"] as const) {
			expect(getModel(provider, modelId)).toMatchObject({
				cost: {
					...cost,
					tiers: [
						{
							inputTokensAbove: 272_000,
							input: cost.input * 2,
							output: cost.output * 1.5,
							cacheRead: cost.cacheRead * 2,
							cacheWrite: cost.cacheWrite * 2,
						},
					],
				},
			});
		}
	});

	it.each(GPT_62_MODEL_IDS)("declares tool search and mid-conversation support for %s", (modelId) => {
		for (const provider of ["openai", "openai-codex"] as const) {
			expect(getModel(provider, modelId)).toMatchObject({
				compat: {
					supportsAdditionalTools: true,
					supportsMidConvoSystemMessages: true,
					supportsOpenAIGrammarTools: true,
					supportsToolSearch: true,
				},
			});
		}
	});

	it.each(GPT_62_MODEL_IDS)("rejects off and minimal reasoning effort for %s", (modelId) => {
		expect(getSupportedThinkingLevels(getModel("openai", modelId)!)).toEqual([
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
	});

	it.each(GPT_62_MODEL_IDS)("orders Codex thinking levels above the clamped minimum for %s", (modelId) => {
		expect(getSupportedThinkingLevels(getModel("openai-codex", modelId)!)).toEqual([
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
	});
});
