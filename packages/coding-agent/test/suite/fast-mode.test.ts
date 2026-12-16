import { getModel } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, vi } from "vitest";
import { InMemorySettingsStorage, SettingsManager } from "../../src/core/settings-manager.ts";
import {
	builtinSlashCommandCompletions,
	matchInteractiveCommand,
	runInteractiveCommand,
} from "../../src/modes/interactive/commands/registry.ts";
import type { CommandContext } from "../../src/modes/shared/commands/context.ts";
import { createHarness } from "./harness.ts";

describe("Fast mode in a session", () => {
	it("persists only user opt-ins, isolated by provider and model even with concurrent writers", async () => {
		const storage = new InMemorySettingsStorage();
		const model = getModel("openai", "gpt-5.5");
		const relay = { ...model, provider: "relay" };
		storage.withLock("project", () => JSON.stringify({ modelFastModes: { "openai/gpt-5.5": true } }));
		const first = SettingsManager.fromStorage(storage);
		const second = SettingsManager.fromStorage(storage);
		expect(first.getModelFastMode(model)).toBe(false);
		first.setModelFastMode(model, true);
		expect(first.getModelFastMode(relay)).toBe(false);
		second.setModelFastMode(relay, true);
		await Promise.all([first.flush(), second.flush()]);
		const child = SettingsManager.fromStorage(storage);
		expect(child.getModelFastMode(model)).toBe(true);
		expect(child.getModelFastMode(relay)).toBe(true);
		expect(child.getModelFastMode({ ...model, id: "gpt-5.4" })).toBe(false);
	});

	it("routes /fast through durable requests, keeps reasoning, and distinguishes a server downgrade", async () => {
		const bodies: Record<string, unknown>[] = [];
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
			bodies.push(JSON.parse(init!.body as string));
			const event = {
				type: "response.completed",
				response: { status: "completed", service_tier: "default", usage: { input_tokens: 12, output_tokens: 1 } },
			};
			return new Response(`data: ${JSON.stringify(event)}\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		});
		const harness = await createHarness({
			modelsJson: {
				providers: {
					relay: {
						api: "openai-responses",
						apiKey: "fixture",
						baseUrl: "https://relay.invalid/v1",
						models: [{ id: "custom", reasoning: true, compat: { supportsFastMode: true } }],
					},
				},
			},
		});
		try {
			const { session } = harness;
			const relay = session.modelRuntime.getModel("relay", "custom")!;
			const showError = vi.fn();
			const showStatus = vi.fn();
			const ctx = { session, showError, showStatus, refreshChrome: vi.fn() } as unknown as CommandContext;
			const run = (text: string) =>
				runInteractiveCommand(
					{
						clearEditor: vi.fn(),
						commandContext: () => ctx,
						handleReloadCommand: vi.fn(),
					},
					matchInteractiveCommand(text)!,
				);
			const fast = builtinSlashCommandCompletions(session).find((cmd) => cmd.name === "fast");
			expect(await fast?.getArgumentCompletions?.("sta")).toEqual([{ value: "status", label: "status" }]);
			await run("/fast on");
			expect(showError).toHaveBeenCalledWith(expect.stringContaining("not supported"));
			await session.setModel(relay);
			session.setThinkingLevel("high");
			await run("/fast nonsense");
			expect(showError).toHaveBeenCalledWith(expect.stringContaining("Usage:"));
			expect(session.fastMode).toBe(false);
			await run("/fast");
			expect(session.fastMode).toBe(true);
			await session.prompt("one");
			expect(bodies[0]).toMatchObject({ service_tier: "priority", reasoning: { effort: "high" } });
			await run("/fast status");
			expect(showStatus).toHaveBeenLastCalledWith(expect.stringContaining("Last request: fast; server: standard"));
			await session.setModel(harness.getModel());
			expect(session.fastMode).toBe(false);
			expect(session.lastModelUsage).toBeUndefined();
			await session.setModel(relay);
			expect(session.fastMode).toBe(true);
			await run("/fast off");
			await session.prompt("two");
			expect(bodies[1]).not.toHaveProperty("service_tier");
			await run("/fast ON");
			expect(session.fastMode).toBe(true);
		} finally {
			fetch.mockRestore();
			harness.cleanup();
		}
	});
});
