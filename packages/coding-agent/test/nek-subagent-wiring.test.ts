import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "../src/core/extensions/types.ts";
import { AWAIT_PROTOCOL_MAX_MS, DEFAULT_NEK_CONFIG } from "../src/extensions/nek/config.ts";
import type { NekRuntime } from "../src/extensions/nek/index.ts";
import { createSessionState } from "../src/extensions/nek/state/session-state.ts";
import { registerSubagents } from "../src/extensions/nek/subagent-wiring.ts";

const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** An ExtensionAPI that records registered tools and keeps event handlers; other calls do nothing. */
function fakeApi() {
	const tools: Array<{ name: string; parameters: unknown }> = [];
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const api = new Proxy(
		{},
		{
			get: (_target, property) => {
				if (property === "registerTool") return (tool: { name: string; parameters: unknown }) => tools.push(tool);
				if (property === "on")
					return (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
						handlers.set(event, [...(handlers.get(event) ?? []), handler]);
					};
				return () => undefined;
			},
		},
	) as ExtensionAPI;
	return { api, tools, handlers };
}

function nekRuntime(): NekRuntime {
	return {
		role: "root",
		config: DEFAULT_NEK_CONFIG,
		session: createSessionState(),
		settleReminderSent: false,
		automaticWorkAllowed: true,
		getSubagents: () => [],
		emitState: () => {},
		emitSubagent: () => {},
	};
}

describe("subagent wiring", () => {
	it("registers await and stop_subagent once; session_start refreshes only the subagent tool", async () => {
		const { api, tools, handlers } = fakeApi();
		registerSubagents(api, nekRuntime());
		expect(tools.map((tool) => tool.name).sort()).toEqual(["await", "stop_subagent", "subagent"]);

		const cwd = mkdtempSync(join(tmpdir(), "nek-wiring-"));
		directories.push(cwd);
		const ctx = {
			cwd,
			hasUI: false,
			scopedModels: [],
			isProjectTrusted: () => false,
			ui: { addAutocompleteProvider: () => {}, notify: () => {} },
		} as unknown as ExtensionContext;
		for (let start = 0; start < 2; start++) {
			for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start" }, ctx);
		}
		expect(tools.map((tool) => tool.name)).toEqual(["subagent", "await", "stop_subagent", "subagent", "subagent"]);
	});

	it("states the stock await default and the protocol limit in the await schema", () => {
		const { api, tools } = fakeApi();
		registerSubagents(api, nekRuntime());
		const schema = JSON.stringify(tools.find((tool) => tool.name === "await")?.parameters);
		expect(schema).toContain(`"maximum":${AWAIT_PROTOCOL_MAX_MS}`);
		expect(schema).toContain(`Defaults to ${DEFAULT_NEK_CONFIG.subagent.awaitDefaultMs}ms`);
		expect(DEFAULT_NEK_CONFIG.subagent.awaitMaxMs).toBe(AWAIT_PROTOCOL_MAX_MS);
	});
});
