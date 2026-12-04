import { CodingTools, createPowerShellTool } from "@earendil-works/pi-durable/tools";
import { expect, it } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { createAllToolDefinitions } from "../src/core/tools/index.ts";
import { createMcpResourceToolDefinitions } from "../src/extensions/mcp/resources.ts";
import { createMcpToolDefinition } from "../src/extensions/mcp/tools.ts";
import { createNekExtension } from "../src/extensions/nek/index.ts";
import { createToolSearchExtension } from "../src/extensions/tool-search/index.ts";

// Deliberately snapshot JSON.stringify, not objects: keyword insertion order is part of the provider prompt cache key.
it("preserves the serialized parameter schemas of built-in and internally registered tools", async () => {
	const cwd = process.cwd();
	const declarations: string[] = [];
	const record = (scope: string, tool: { name: string; parameters: object }) => {
		declarations.push(`${scope}/${tool.name}\t${JSON.stringify(tool.parameters)}`);
	};
	for (const tool of Object.values(createAllToolDefinitions(cwd))) record("host", tool);
	for (const tool of [...(CodingTools.tools ?? []), createPowerShellTool()]) record("durable", tool);
	for (const [scope, factory] of [
		["nek", createNekExtension({ role: "root" })],
		["child", createNekExtension({ role: "subagent" })],
		["search", createToolSearchExtension()],
	] as const) {
		const extension = await loadExtensionFromFactory(factory, cwd, createEventBus(), createExtensionRuntime());
		for (const { definition } of extension.tools.values()) record(scope, definition);
	}
	for (const definition of createMcpResourceToolDefinitions({ exposure: "direct", servers: () => [] }))
		record("mcp", definition);
	record(
		"mcp",
		createMcpToolDefinition({
			server: "fixture",
			tool: {
				name: "echo",
				inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
			},
			name: "mcp__fixture__echo",
			exposure: "deferred",
			namespace: { name: "mcp__fixture" },
			timeoutMs: 1000,
			getClient: async () => {
				throw new Error("not called");
			},
		}),
	);
	await expect(`${declarations.sort().join("\n")}\n`).toMatchFileSnapshot("./fixtures/tool-schema-wire.txt");
});
