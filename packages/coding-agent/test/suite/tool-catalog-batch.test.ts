import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { batchToolRegistrations } from "../../src/core/extensions/loader.ts";
import type { ExtensionAPI, ToolDefinition } from "../../src/core/extensions/types.ts";
import { createHarness, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

function tool(name: string, exposure: ToolDefinition["exposure"] = "deferred"): ToolDefinition {
	return {
		name,
		label: name,
		description: `Catalog tool ${name}`,
		parameters: Type.Object({ arg: Type.String() }),
		exposure,
		execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
	};
}

async function bound(): Promise<{ harness: Harness; pi: ExtensionAPI; refreshes: () => number }> {
	let pi: ExtensionAPI | undefined;
	const harness = await createHarness({
		extensionFactories: [
			(api) => {
				pi = api;
			},
		],
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({ mode: "print" });
	const refresh = vi.spyOn(harness.session as unknown as { _refreshToolRegistry: () => void }, "_refreshToolRegistry");
	return { harness, pi: pi!, refreshes: () => refresh.mock.calls.length };
}

describe("batched tool registrations", () => {
	it("refresh the registry once per batch, nested batches included", async () => {
		const { harness, pi, refreshes } = await bound();
		batchToolRegistrations(pi, () => {
			for (let index = 0; index < 200; index++) pi.registerTool(tool(`catalog_${index}`));
			batchToolRegistrations(pi, () => {
				for (let index = 200; index < 400; index++) pi.registerTool(tool(`catalog_${index}`));
			});
			expect(refreshes()).toBe(0);
		});
		expect(refreshes()).toBe(1);
		const names = new Set(harness.session.getAllTools().map((each) => each.name));
		for (let index = 0; index < 400; index++) expect(names.has(`catalog_${index}`)).toBe(true);
	});

	it("leave a single registration immediate and a batch without registrations silent", async () => {
		const { harness, pi, refreshes } = await bound();
		pi.registerTool(tool("single", "direct"));
		expect(refreshes()).toBe(1);
		expect(harness.session.getActiveToolNames()).toContain("single");
		batchToolRegistrations(pi, () => {});
		expect(refreshes()).toBe(1);
	});

	it("still refresh once when the batch throws", async () => {
		const { harness, pi, refreshes } = await bound();
		expect(() =>
			batchToolRegistrations(pi, () => {
				pi.registerTool(tool("before_failure"));
				throw new Error("catalog failed");
			}),
		).toThrow("catalog failed");
		expect(refreshes()).toBe(1);
		expect(harness.session.getAllTools().some((each) => each.name === "before_failure")).toBe(true);
	});
});
