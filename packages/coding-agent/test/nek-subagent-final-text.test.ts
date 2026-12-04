import { describe, expect, it } from "vitest";
import { truncateSubagentText } from "../src/extensions/nek/services/subagent-registry.ts";
import { toRpcSubagentRecord } from "../src/extensions/nek/state/subagents.ts";
import type { SubagentRecord } from "../src/extensions/nek/types.ts";

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

describe("truncateSubagentText", () => {
	it("keeps text within the limit unchanged", () => {
		expect(truncateSubagentText("short\r\nresult", 100)).toBe("short\r\nresult");
	});

	it("keeps the start of a single line over the limit, with a note", () => {
		const json = JSON.stringify({ items: Array.from({ length: 5000 }, (_, index) => ({ index })) });
		const result = truncateSubagentText(json, 32_768);
		expect(bytes(result)).toBeLessThanOrEqual(32_768);
		expect(result.startsWith('{"items":[{"index":0}')).toBe(true);
		expect(result).toMatch(/\[Truncated to 32\.0KB; the full text is \d+\.\dKB\]$/);
	});

	it("cuts only at character boundaries", () => {
		for (const unit of ["中文段落", "😀", "e\u0301", "a"]) {
			const text = unit.repeat(2000);
			for (const limit of [97, 98, 99, 100, 101]) {
				const result = truncateSubagentText(text, limit);
				expect(bytes(result)).toBeLessThanOrEqual(limit);
				expect(result).not.toContain("\ufffd");
				const head = result.split("\n\n[Truncated")[0]!;
				expect(text.startsWith(head)).toBe(true);
			}
		}
	});

	it("keeps lines before the cut whole and handles tiny limits", () => {
		const text = `first line\nsecond line\n${"x".repeat(500)}`;
		const result = truncateSubagentText(text, 120);
		expect(result.startsWith("first line\nsecond line\nxxx")).toBe(true);
		expect(truncateSubagentText(text, 0)).toBe("");
		expect(truncateSubagentText("😀😀", 3)).toBe("");
		expect(truncateSubagentText("😀😀", 5)).toBe("😀");
	});
});

describe("toRpcSubagentRecord", () => {
	const record: SubagentRecord = {
		id: "child",
		type: "worker",
		description: "work",
		background: true,
		status: "completed",
		startedAt: 1,
		observed: true,
		finalText: `${"a".repeat(4095)}😀tail`,
	};

	it("drops the observed marker and cuts the final text at a character boundary", () => {
		const rpc = toRpcSubagentRecord(record);
		expect("observed" in rpc).toBe(false);
		expect(rpc.finalText).toBe("a".repeat(4095));
		expect(record.observed).toBe(true);
		expect(toRpcSubagentRecord({ ...record, finalText: "short" }).finalText).toBe("short");
	});
});
