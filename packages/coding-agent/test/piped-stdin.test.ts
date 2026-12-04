import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { MAX_PIPED_STDIN_LENGTH, readPipedStdin } from "../src/cli/piped-stdin.ts";

function pipe(): PassThrough & { isTTY?: boolean } {
	return new PassThrough();
}

describe("readPipedStdin", () => {
	it("reads nothing from a terminal", async () => {
		const stdin = pipe();
		stdin.isTTY = true;
		stdin.write("not read");
		await expect(readPipedStdin(stdin)).resolves.toBeUndefined();
		expect(stdin.listenerCount("data")).toBe(0);
	});

	it("returns the trimmed input, and nothing for blank input", async () => {
		const stdin = pipe();
		const read = readPipedStdin(stdin, 64);
		stdin.write("  summarize ");
		stdin.end("this\n\n");
		await expect(read).resolves.toBe("summarize this");

		const blank = pipe();
		const nothing = readPipedStdin(blank, 64);
		blank.end(" \n\t ");
		await expect(nothing).resolves.toBeUndefined();
	});

	it("accepts input of exactly the limit", async () => {
		const stdin = pipe();
		const read = readPipedStdin(stdin, 8);
		stdin.end("12345678");
		await expect(read).resolves.toBe("12345678");
	});

	it("rejects input over the limit and stops reading", async () => {
		const stdin = pipe();
		const read = readPipedStdin(stdin, 8);
		stdin.write("12345");
		stdin.write("6789");
		await expect(read).rejects.toThrow(
			"Piped input is larger than 8 characters. Save it to a file and ask nek to read the file instead.",
		);
		expect(stdin.listenerCount("data")).toBe(0);
		expect(stdin.isPaused()).toBe(true);
	});

	it("names the default limit in MB", async () => {
		expect(MAX_PIPED_STDIN_LENGTH).toBe(64 * 1024 * 1024);
		const stdin = pipe();
		const read = readPipedStdin(stdin, 2 * 1024 * 1024);
		stdin.write("x".repeat(2 * 1024 * 1024 + 1));
		await expect(read).rejects.toThrow("Piped input is larger than 2 MB.");
	});
});
