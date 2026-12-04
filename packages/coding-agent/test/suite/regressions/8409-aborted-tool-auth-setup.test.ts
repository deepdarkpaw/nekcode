import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

describe("issue #8409 aborted tool auth setup", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	it("reports aborted when the next auth setup receives the cancelled tool signal", async () => {
		let toolSignal: AbortSignal | undefined;
		let markToolStarted = () => {};
		const toolStarted = new Promise<void>((resolve) => {
			markToolStarted = resolve;
		});
		const blockingTool: AgentTool = {
			name: "block",
			label: "Block",
			description: "Blocks until aborted",
			parameters: Type.Object({}),
			execute: async (_toolCallId, _params, signal) => {
				toolSignal = signal;
				markToolStarted();
				await new Promise<void>((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return { content: [{ type: "text", text: "tool aborted" }], details: {} };
			},
		};
		harness = await createHarness({ tools: [blockingTool] });
		const modelRuntime = harness.session.modelRuntime;
		harness.session.agent.streamFunction = (model, context, options) =>
			modelRuntime.streamSimple(model, context, options);
		harness.setResponses([fauxAssistantMessage(fauxToolCall("block", {}), { stopReason: "toolUse" })]);

		const prompt = harness.session.prompt("run the blocking tool");
		await toolStarted;
		await harness.session.abort();
		await prompt;

		// Durable stops at the tool boundary instead of making a second provider request itself.
		expect(toolSignal?.aborted).toBe(true);
		const next = modelRuntime.streamSimple(harness.getModel(), { messages: [] }, { signal: toolSignal });
		const events = [];
		for await (const event of next) events.push(event);
		expect(events).toMatchObject([{ type: "error", reason: "aborted", error: { stopReason: "aborted" } }]);
		expect((await next.result()).stopReason).toBe("aborted");
	});
});
