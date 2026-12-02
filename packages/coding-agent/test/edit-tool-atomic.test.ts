import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { atomicWriteFileAsync } from "../src/core/tools/atomic-write.ts";
import { createEditTool, createEditToolDefinition } from "../src/core/tools/edit.ts";
import { createReadStateStore } from "../src/core/tools/read-state.ts";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return { ...actual, renameSync: vi.fn(actual.renameSync) };
});
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, platform: vi.fn(actual.platform) };
});
vi.mock("node:timers/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:timers/promises")>();
	return { ...actual, setTimeout: vi.fn(actual.setTimeout) };
});

const tempDirs: string[] = [];

function createTarget() {
	const dir = mkdtempSync(join(tmpdir(), "pi-edit-atomic-"));
	tempDirs.push(dir);
	const filePath = join(dir, "atomic.txt");
	writeFileSync(filePath, "before\n", "utf8");
	return { dir, filePath };
}

function failNextRename(code: string, message = code): Error {
	const error = Object.assign(new Error(message), { code });
	vi.mocked(renameSync).mockImplementationOnce(() => {
		throw error;
	});
	return error;
}

afterEach(() => {
	vi.resetAllMocks();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("edit atomic write boundary", () => {
	it("does not alter the target when the write operation fails", async () => {
		const { dir, filePath } = createTarget();
		const readState = createReadStateStore();
		readState.set(filePath, {
			content: "before\n",
			timestamp: Math.floor(statSync(filePath).mtimeMs),
			offset: undefined,
			limit: undefined,
		});
		const tool = createEditToolDefinition(dir, {
			readState,
			operations: {
				access: async () => {},
				readFile: async () => Buffer.from("before\n", "utf8"),
				writeFile: async () => {
					throw new Error("disk full");
				},
			},
		});

		await expect(
			tool.execute(
				"atomic-failure",
				{ file_path: filePath, old_string: "before", new_string: "after" },
				undefined,
				undefined,
				{} as never,
			),
		).rejects.toThrow("disk full");
		expect(readFileSync(filePath, "utf8")).toBe("before\n");
		expect(readState.get(filePath)?.content).toBe("before\n");
	});
});

describe("Windows atomic rename retry", () => {
	beforeEach(() => {
		vi.mocked(platform).mockReturnValue("win32");
	});

	it.each(["EPERM", "EBUSY"])("waits 1 second before retrying %s with the same staged file", async (code) => {
		const { dir, filePath } = createTarget();
		const waiting = Promise.withResolvers<void>();
		vi.mocked(delay).mockReturnValueOnce(waiting.promise);
		failNextRename(code);

		const write = atomicWriteFileAsync(filePath, "after\n", { encoding: "utf8" });
		expect(delay).toHaveBeenCalledExactlyOnceWith(1_000, undefined, { signal: undefined });
		expect(renameSync).toHaveBeenCalledTimes(1);
		const firstArguments = vi.mocked(renameSync).mock.calls[0]!;
		expect(readFileSync(firstArguments[0], "utf8")).toBe("after\n");
		expect(readFileSync(filePath, "utf8")).toBe("before\n");
		waiting.resolve();
		await write;

		expect(renameSync).toHaveBeenCalledTimes(2);
		expect(renameSync).toHaveBeenNthCalledWith(2, ...firstArguments);
		expect(readFileSync(filePath, "utf8")).toBe("after\n");
		expect(readdirSync(dir)).toEqual(["atomic.txt"]);
	});

	it("reports the second error and removes the staged file when the retry fails", async () => {
		const { dir, filePath } = createTarget();
		vi.mocked(delay).mockResolvedValueOnce(undefined);
		failNextRename("EPERM");
		const retryError = failNextRename("EPERM", "file still locked");

		await expect(atomicWriteFileAsync(filePath, "after\n", { encoding: "utf8" })).rejects.toBe(retryError);

		expect(delay).toHaveBeenCalledTimes(1);
		expect(renameSync).toHaveBeenCalledTimes(2);
		expect(readFileSync(filePath, "utf8")).toBe("before\n");
		expect(readdirSync(dir)).toEqual(["atomic.txt"]);
	});

	it.each([
		["win32", "ENOSPC"],
		["linux", "EPERM"],
	] as const)("does not retry %s %s", async (os, code) => {
		const { dir, filePath } = createTarget();
		vi.mocked(platform).mockReturnValue(os);
		const error = failNextRename(code);

		await expect(atomicWriteFileAsync(filePath, "after\n", { encoding: "utf8" })).rejects.toBe(error);

		expect(delay).not.toHaveBeenCalled();
		expect(renameSync).toHaveBeenCalledTimes(1);
		expect(readFileSync(filePath, "utf8")).toBe("before\n");
		expect(readdirSync(dir)).toEqual(["atomic.txt"]);
	});

	it("does not overwrite a file changed during the retry delay", async () => {
		const { dir, filePath } = createTarget();
		vi.mocked(delay).mockResolvedValueOnce(undefined);
		failNextRename("EPERM");

		const write = atomicWriteFileAsync(filePath, "after\n", { encoding: "utf8" });
		writeFileSync(filePath, "changed by another process\n");
		await expect(write).rejects.toThrow("File changed while waiting to retry replacement");

		expect(renameSync).toHaveBeenCalledTimes(1);
		expect(readFileSync(filePath, "utf8")).toBe("changed by another process\n");
		expect(readdirSync(dir)).toEqual(["atomic.txt"]);
	});

	it("cancels a pending edit retry without committing the staged file", async () => {
		const { dir, filePath } = createTarget();
		const controller = new AbortController();
		const renameAttempted = Promise.withResolvers<void>();
		vi.mocked(renameSync).mockImplementationOnce(() => {
			renameAttempted.resolve();
			throw Object.assign(new Error("file locked"), { code: "EPERM" });
		});
		const tool = createEditTool(dir);
		const write = tool.execute(
			"abort-retry",
			{ file_path: filePath, old_string: "before", new_string: "after" },
			controller.signal,
		);

		await renameAttempted.promise;
		controller.abort();
		await expect(write).rejects.toThrow("Operation aborted");

		expect(delay).toHaveBeenCalledExactlyOnceWith(1_000, undefined, { signal: controller.signal });
		expect(renameSync).toHaveBeenCalledTimes(1);
		expect(readFileSync(filePath, "utf8")).toBe("before\n");
		expect(readdirSync(dir)).toEqual(["atomic.txt"]);
	});
});
