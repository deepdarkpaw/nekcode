import { resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import {
	computeFileLists,
	createFileOps,
	extractFileOpsFromMessages,
	formatFileOperations,
} from "../../src/core/compaction/utils.ts";
import { createBashToolDefinition } from "../../src/core/tools/bash.ts";
import { createFindToolDefinition } from "../../src/core/tools/find.ts";
import { createReadToolDefinition } from "../../src/core/tools/read.ts";

describe("tool path and file evidence contracts", () => {
	it("returns find results relative to cwd so they can be passed directly to read", async () => {
		const cwd = process.cwd();
		const searchPath = resolve(cwd, "src");
		const filePath = resolve(searchPath, "core/tools/read.ts");
		const find = createFindToolDefinition(cwd, {
			operations: {
				exists: () => true,
				glob: () => [filePath],
			},
		});

		const found = await find.execute(
			"find-contract",
			{ pattern: "read.ts", path: "src" },
			undefined,
			undefined,
			undefined as never,
		);
		const output = found.content[0]?.type === "text" ? found.content[0].text : "";
		expect(output.trim()).toBe("src/core/tools/read.ts");

		const read = createReadToolDefinition(cwd);
		const result = await read.execute(
			"read-contract",
			{ path: "src/core/tools/read.ts", limit: 1 },
			undefined,
			undefined,
			undefined as never,
		);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain('import { constants } from "node:fs";');
	});

	it("keeps optional tool arguments optional on the provider wire schema", () => {
		expect(createReadToolDefinition(process.cwd()).constrainedSampling).toBe(false);
		expect(createBashToolDefinition(process.cwd()).constrainedSampling).toBe(false);
	});

	it("does not record failed tool calls as file evidence during compaction", () => {
		const fileOps = createFileOps();
		extractFileOpsFromMessages(
			[
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "missing.ts" } }],
					timestamp: 1,
				} as unknown as AgentMessage,
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "ENOENT" }],
					isError: true,
					timestamp: 2,
				},
			],
			fileOps,
		);

		const lists = computeFileLists(fileOps);
		expect(lists.readFiles).toEqual([]);
		expect(formatFileOperations(lists.readFiles, lists.modifiedFiles)).toBe("");
	});
});
