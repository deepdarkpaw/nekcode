import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { resolveExtensionDirectoryEntries } from "../src/core/nek-manifest.ts";
import { collectShallowFiles, prefixIgnorePattern } from "../src/core/resource-discovery/ignore.ts";

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "nek-discovery-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("shared resource discovery helpers", () => {
	test("rebases ignore lines with gitignore escapes", () => {
		expect(prefixIgnorePattern("# comment", "a/")).toBeNull();
		expect(prefixIgnorePattern("   ", "a/")).toBeNull();
		expect(prefixIgnorePattern(String.raw`\#literal`, "a/")).toBe(String.raw`a/\#literal`);
		expect(prefixIgnorePattern("!keep.md", "a/")).toBe("!a/keep.md");
		expect(prefixIgnorePattern(String.raw`\!bang.md`, "a/")).toBe("a/!bang.md");
		expect(prefixIgnorePattern("/root.md", "a/")).toBe("a/root.md");
		expect(prefixIgnorePattern("x.md", "")).toBe("x.md");
	});

	test("collects one level of matching files, honoring ignore files", () => {
		const dir = tempDir();
		for (const name of ["a.md", "b.md", "c.json", ".hidden.md"]) writeFileSync(join(dir, name), "");
		mkdirSync(join(dir, "sub"));
		writeFileSync(join(dir, "sub", "nested.md"), "");
		mkdirSync(join(dir, "node_modules"));
		writeFileSync(join(dir, ".gitignore"), "b.md\n");
		expect(collectShallowFiles(dir, ".md").sort()).toEqual([join(dir, "a.md")]);
		expect(collectShallowFiles(dir, ".json")).toEqual([join(dir, "c.json")]);
		expect(collectShallowFiles(join(dir, "missing"), ".md")).toEqual([]);
	});

	test("resolves directory extension entries: manifest first, then index.ts, then index.js", () => {
		const dir = tempDir();
		expect(resolveExtensionDirectoryEntries(dir)).toBeNull();
		writeFileSync(join(dir, "index.js"), "");
		expect(resolveExtensionDirectoryEntries(dir)).toEqual([join(dir, "index.js")]);
		writeFileSync(join(dir, "index.ts"), "");
		expect(resolveExtensionDirectoryEntries(dir)).toEqual([join(dir, "index.ts")]);
		writeFileSync(join(dir, "main.ts"), "");
		writeFileSync(join(dir, "package.json"), JSON.stringify({ nek: { extensions: ["./main.ts", "./missing.ts"] } }));
		expect(resolveExtensionDirectoryEntries(dir)).toEqual([join(dir, "main.ts")]);
		writeFileSync(join(dir, "package.json"), JSON.stringify({ nek: { extensions: ["./missing.ts"] } }));
		expect(resolveExtensionDirectoryEntries(dir)).toEqual([join(dir, "index.ts")]);
	});
});
