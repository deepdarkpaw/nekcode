import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { attachJsonlLineReader, serializeJsonLine } from "../src/modes/rpc/jsonl.ts";

describe("RPC JSONL framing", () => {
	test("serializes strict JSONL records without escaping Unicode separators", () => {
		const line = serializeJsonLine({ text: "a\u2028b\u2029c" });

		expect(line).toContain("a\u2028b\u2029c");
		expect(line.endsWith("\n")).toBe(true);
		expect(JSON.parse(line.trim())).toEqual({ text: "a\u2028b\u2029c" });
	});

	test("splits on LF only and preserves U+2028/U+2029 inside payloads", async () => {
		const lines: string[] = [];
		const stream = Readable.from([serializeJsonLine({ text: "a\u2028b\u2029c" })]);

		const done = new Promise<void>((resolve) => {
			stream.on("end", resolve);
		});

		attachJsonlLineReader(stream, (line) => {
			lines.push(line);
		});

		await done;

		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0])).toEqual({ text: "a\u2028b\u2029c" });
	});

	test("handles CRLF-delimited input", async () => {
		const lines: string[] = [];
		const stream = Readable.from([Buffer.from('{"a":1}\r\n{"b":2}\r\n')]);

		const done = new Promise<void>((resolve) => {
			stream.on("end", resolve);
		});

		attachJsonlLineReader(stream, (line) => {
			lines.push(line);
		});

		await done;

		expect(lines).toEqual(['{"a":1}', '{"b":2}']);
	});

	test("emits a final line without trailing LF", async () => {
		const lines: string[] = [];
		const stream = Readable.from([Buffer.from('{"a":1}')]);

		const done = new Promise<void>((resolve) => {
			stream.on("end", resolve);
		});

		attachJsonlLineReader(stream, (line) => {
			lines.push(line);
		});

		await done;

		expect(lines).toEqual(['{"a":1}']);
	});

	test("keeps a GUI response with Unicode separators in one record", async () => {
		const record = {
			id: "s1",
			type: "response",
			command: "list_sessions",
			success: true,
			data: { sessions: [{ firstMessage: "line one\u2028line two\u2029line three" }] },
		};
		const lines: string[] = [];
		const stream = Readable.from([serializeJsonLine(record)]);

		const done = new Promise<void>((resolve) => {
			stream.on("end", resolve);
		});

		attachJsonlLineReader(stream, (line) => {
			lines.push(line);
		});

		await done;

		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0])).toEqual(record);
	});

	/** Feed `chunks` (strings or buffers) to a reader and collect what it emits. */
	async function read(chunks: Array<string | Buffer>, maxLineLength?: number) {
		const lines: string[] = [];
		const overflows: number[] = [];
		const stream = Readable.from(chunks);
		const done = new Promise<void>((resolve) => stream.on("end", resolve));
		attachJsonlLineReader(stream, (line) => lines.push(line), {
			maxLineLength,
			onOverflow: (length) => overflows.push(length),
		});
		await done;
		return { lines, overflows };
	}

	test("joins a record split over many chunks, including a UTF-8 character split across chunks", async () => {
		const record = { text: "中文 😀 ".repeat(2000) };
		const bytes = Buffer.from(serializeJsonLine(record));
		const chunks: Buffer[] = [];
		for (let offset = 0; offset < bytes.length; offset += 7) chunks.push(bytes.subarray(offset, offset + 7));
		const { lines } = await read([...chunks, Buffer.from('{"next":true}\n')]);
		expect(lines.map((line) => JSON.parse(line))).toEqual([record, { next: true }]);
	});

	test("emits several records of one chunk and a last record without LF", async () => {
		const { lines } = await read(['{"a":1}\n{"b":2}\r\n{"c"', ":3}"]);
		expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
	});

	test("drops a record over the limit and resumes at the next one", async () => {
		const big = `{"big":"${"x".repeat(100)}"}`;
		const { lines, overflows } = await read([big.slice(0, 40), big.slice(40), '\n{"ok":1}\n', `${big}\n`], 64);
		expect(lines).toEqual(['{"ok":1}']);
		expect(overflows).toHaveLength(2);
		expect(overflows[0]).toBeGreaterThan(64);
		// An overflowing record left at the end is dropped too.
		expect((await read(['{"ok":2}\n', big], 64)).lines).toEqual(['{"ok":2}']);
	});
});
