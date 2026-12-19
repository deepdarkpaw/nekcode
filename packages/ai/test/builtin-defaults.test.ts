import { describe, expect, it } from "vitest";
import { getSupportedThinkingLevels } from "../src/models.ts";
import { generateCatalogFixture } from "./catalog-fixture.ts";

const base = { tool_call: true, reasoning: true, limit: { context: 1048576, output: 393216 } };
const effort = { type: "effort", values: ["low", "high", "max"] };

describe("native model defaults", () => {
	it("uses the current DeepSeek alias name, limits and toggle independently of effort", () => {
		const models = generateCatalogFixture("deepseek", {
			"deepseek-v4-pro": { ...base, reasoning_options: [{ type: "toggle" }, effort] },
			"deepseek-flash": {
				...base,
				name: "DeepSeek V4.1 Flash 1214",
				modalities: { input: ["text", "image"] },
				reasoning_options: [{ type: "toggle" }, effort],
			},
		});
		expect(getSupportedThinkingLevels(models["deepseek-v4-pro"])).toEqual(["off", "low", "high", "max"]);
		const model = models["deepseek-flash"];
		expect(model).toMatchObject({
			name: "DeepSeek V4.1 Flash 1214",
			contextWindow: 1048576,
			maxTokens: 393216,
			input: ["text", "image"],
			compat: { thinkingFormat: "deepseek" },
		});
		expect(getSupportedThinkingLevels(model)).toEqual(["off", "low", "high", "max"]);
	});

	it("preserves non-contiguous Kimi K3.1 Pro effort levels", () => {
		const models = generateCatalogFixture("moonshotai", {
			"kimi-k3.1-pro": { ...base, reasoning_options: [effort] },
		});
		expect(getSupportedThinkingLevels(models["kimi-k3.1-pro"])).toEqual(["low", "high", "max"]);
	});

	it("applies Fable effort metadata after selecting adaptive thinking", () => {
		const levels = { type: "effort", values: ["low", "medium", "high", "xhigh", "max"] };
		const models = generateCatalogFixture("anthropic", {
			"claude-fable-5-2": { ...base, reasoning_options: [levels] },
			"claude-haiku-5-5": { ...base, reasoning_options: [{ type: "toggle" }, levels] },
		});
		expect(getSupportedThinkingLevels(models["claude-haiku-5-5"])).toEqual(["off", ...levels.values]);
		expect(getSupportedThinkingLevels(models["claude-fable-5-2"])).toEqual(["low", "medium", "high", "xhigh", "max"]);
	});
});
