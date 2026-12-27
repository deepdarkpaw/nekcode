import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { computeFileLists, createFileOps, extractFileOpsFromMessages } from "../src/core/compaction/utils.ts";

function assistantWithToolCalls(calls: Array<{ name: string; arguments: Record<string, unknown> }>): AgentMessage {
	return {
		role: "assistant",
		content: calls.map((call, index) => ({ type: "toolCall", id: `call-${index}`, ...call })),
	} as AgentMessage;
}

describe("extractFileOpsFromMessages", () => {
	it("tracks successful edit calls that use the Claude Code file_path argument", () => {
		const fileOps = createFileOps();
		const assistant = assistantWithToolCalls([
			{ name: "read", arguments: { path: "src/a.ts" } },
			{ name: "edit", arguments: { file_path: "src/b.ts", old_string: "x", new_string: "y" } },
			{ name: "write", arguments: { path: "src/c.ts", content: "" } },
		]);
		extractFileOpsFromMessages(
			[
				assistant,
				...(["read", "edit", "write"] as const).map((toolName, index) => ({
					role: "toolResult" as const,
					toolCallId: `call-${index}`,
					toolName,
					content: [{ type: "text" as const, text: "ok" }],
					isError: false,
					timestamp: index + 1,
				})),
			],
			fileOps,
		);

		expect([...fileOps.edited]).toEqual(["src/b.ts"]);
		expect(computeFileLists(fileOps)).toEqual({ readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts", "src/c.ts"] });
	});
});
