import { describe, expect, it } from "vitest";
import { streamSimple as anthropic } from "../src/api/anthropic-messages.ts";
import { streamSimple as chat } from "../src/api/openai-completions.ts";
import { streamSimple as responses } from "../src/api/openai-responses.ts";
import { type Api, calculateCost, type Model, normalizeContext, supportsFastMode } from "../src/index.ts";

const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });

function model<T extends Api>(api: T, id: string): Model<T> {
	return {
		api,
		id,
		name: id,
		provider: "relay",
		baseUrl: "https://relay.invalid/v1",
		input: ["text"],
		reasoning: true,
		cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1.25 },
		contextWindow: 200000,
		maxTokens: 8192,
	};
}

/** Exercise SDK serialization, including Anthropic's betas-to-header conversion, without network access. */
function fixture(events: { type?: string; [key: string]: unknown }[]) {
	const requests: { body: Record<string, unknown>; headers: Headers }[] = [];
	const fetch: typeof globalThis.fetch = async (_url, init) => {
		requests.push({ body: JSON.parse(init!.body as string), headers: new Headers(init!.headers) });
		const sse = events
			.map((event) => `${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`)
			.join("");
		return new Response(sse, { headers: { "content-type": "text/event-stream" } });
	};
	return { requests, options: { apiKey: "fixture", maxRetries: 0, fetch } };
}

function completed(tier?: string) {
	return {
		type: "response.completed",
		response: { status: "completed", service_tier: tier, usage: { input_tokens: 1000, output_tokens: 100 } },
	};
}

describe("Fast mode", () => {
	it.each([
		["openai-responses", "gpt-5.5-2026-04-23", true],
		["openai-completions", "openai/gpt-6.2-sol", true],
		["openai-completions", "local-model", false],
		["openai-codex-responses", "gpt-5.4", true],
		["anthropic-messages", "claude-opus-4-6", false],
		["anthropic-messages", "claude-fable-5-2", true],
		["anthropic-messages", "claude-mythos-5-2", true],
		["google-generative-ai", "gpt-5.5", false],
	] as const)("checks protocol and model independently of the provider: %s %s", (api, id, expected) => {
		expect(supportsFastMode(model(api, id))).toBe(expected);
	});

	it.each([
		["fast", "fast", 2.5],
		["priority", "fast", 2.5],
		["default", "standard", 1],
		["auto", undefined, 2.5],
		[undefined, undefined, 2.5],
	] as const)("sends priority independently of reasoning and respects reported tier %s", async (tier, speed, rate) => {
		const { requests, options } = fixture([completed(tier)]);
		const result = await responses(model("openai-responses", "gpt-5.5"), context, {
			...options,
			fastMode: true,
			reasoning: "high",
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(requests[0].body).toMatchObject({ service_tier: "priority", reasoning: { effort: "high" } });
		expect(result.usage.requestedSpeed).toBe("fast");
		expect(result.usage.speed).toBe(speed);
		expect(result.usage.cost.total).toBeCloseTo(0.0014 * rate, 9);
	});

	it("leaves existing sampling overrides intact and estimates from the final payload after hooks", async () => {
		const { requests, options } = fixture([completed()]);
		const target = model("openai-responses", "gpt-5.5");
		target.samplingParams = { service_tier: "flex" };
		const result = await responses(target, context, { ...options, fastMode: true }).result();
		expect(requests[0].body.service_tier).toBe("flex");
		expect(result.usage.requestedSpeed).toBe("flex");
		expect(result.usage.cost.total).toBeCloseTo(0.0007, 9);
		const overridden = await responses(target, context, {
			...options,
			onPayload: (body) => ({ ...(body as object), service_tier: "priority" }),
		}).result();
		expect(overridden.usage.requestedSpeed).toBe("fast");
		expect(overridden.usage.cost.total).toBeCloseTo(0.0035, 9);
	});

	it("retains a Chat Completions tier reported before the separate usage chunk", async () => {
		const { requests, options } = fixture([
			{ service_tier: "priority", choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] },
			{ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100 } },
		]);
		const result = await chat(model("openai-completions", "gpt-4.1"), context, {
			...options,
			fastMode: true,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(requests[0].body.service_tier).toBe("priority");
		expect(result.usage).toMatchObject({ requestedSpeed: "fast", speed: "fast" });
		expect(result.usage.cost.total).toBeCloseTo(0.0014 * 1.75, 9);
	});

	it.each([
		["claude-opus-5-5", "fast", false],
		["anthropic/claude-opus-5", "standard", true],
	] as const)("sends speed, preserves existing betas and prices reported usage for %s", async (id, speed, beta) => {
		const { requests, options } = fixture([
			{
				type: "message_start",
				message: {
					id: "test",
					model: id,
					usage: {
						speed,
						input_tokens: 1000,
						cache_read_input_tokens: 1000,
						cache_creation_input_tokens: 1000,
						cache_creation: { ephemeral_1h_input_tokens: 1000 },
					},
				},
			},
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 100 } },
			{ type: "message_stop" },
		]);
		const target = model("anthropic-messages", id);
		const result = await anthropic(target, context, {
			...options,
			headers: { "anthropic-beta": "custom-feature" },
			fastMode: true,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(requests[0].body.speed).toBe("fast");
		expect(requests[0].body).not.toHaveProperty("service_tier");
		expect(requests[0].headers.get("anthropic-beta")).toBe(
			beta ? "custom-feature,fast-mode-2026-02-01" : "custom-feature",
		);
		expect(result.usage).toMatchObject({ requestedSpeed: "fast", speed });
		const total = speed === "fast" ? 0.007 : 0.0035;
		expect(result.usage.cost.total).toBeCloseTo(total, 9);
		expect(calculateCost(target, result.usage).total).toBeCloseTo(total, 9);
	});

	it("never re-enables a suppressed Anthropic beta header or silently downgrades the preview", async () => {
		const { requests, options } = fixture([]);
		const result = await anthropic(model("anthropic-messages", "claude-opus-5"), context, {
			...options,
			fastMode: true,
			headers: { "anthropic-beta": null },
		}).result();
		expect(result.errorMessage).toContain("fast-mode-2026-02-01");
		expect(requests).toHaveLength(0);
	});

	it("does not opt in by default and rejects unsupported requests before sending", async () => {
		const { requests, options } = fixture([completed()]);
		const target = model("openai-responses", "gpt-5.5");
		await responses(target, context, options).result();
		expect(requests[0].body).not.toHaveProperty("service_tier");
		target.compat = { supportsFastMode: false };
		const error = await responses(target, context, { ...options, fastMode: true }).result();
		expect(error.errorMessage).toContain("Fast mode is not supported");
		expect(requests).toHaveLength(1);
	});
});
