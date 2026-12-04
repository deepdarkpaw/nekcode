import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { bundleFacets } from "../src/bundler.ts";

const fault = vi.hoisted(() => ({ platform: "win32", code: "EPERM", fail: 0, attempts: 0 }));
vi.mock("node:os", async (load) => ({ ...(await load<typeof import("node:os")>()), platform: () => fault.platform }));
vi.mock("node:fs/promises", async (load) => {
	const fs = await load<typeof import("node:fs/promises")>();
	return {
		...fs,
		rename: async (from: string, to: string) => {
			if (basename(from).startsWith(".bundle.tmp-") && basename(to) === "bundle" && ++fault.attempts <= fault.fail) {
				throw Object.assign(new Error("publication blocked"), { code: fault.code });
			}
			return fs.rename(from, to);
		},
	};
});

let directory: string;
afterEach(async () => {
	if (directory) await rm(directory, { force: true, recursive: true });
});

it.each([
	["win32", "EPERM", 1, 2, true],
	["win32", "EBUSY", 2, 3, true],
	["win32", "EPERM", 20, 4, false],
	["win32", "EACCES", 1, 1, false],
	["linux", "EBUSY", 1, 1, false],
] as const)(
	"publishes or restores the prior bundle for %s %s after %i lock failures",
	async (platform, code, fail, attempts, ok) => {
		Object.assign(fault, { platform, code, fail, attempts: 0 });
		directory = await mkdtemp(join(tmpdir(), "chord-publish-"));
		const out = join(directory, "bundle");
		await mkdir(out);
		await writeFile(join(out, "prior"), "original");
		await writeFile(join(directory, "entry.ts"), "export default {id:'fixture',setup(){}};");
		const publish = bundleFacets({
			workingDirectory: directory,
			outdir: out,
			entries: { test: "entry.ts" },
			plugin: { id: "fixture" },
		});
		if (ok) {
			expect((await publish).manifest.entries.test).toBeDefined();
			expect(await readdir(out)).not.toContain("prior");
		} else {
			await expect(publish).rejects.toMatchObject({ code });
			expect(await readFile(join(out, "prior"), "utf8")).toBe("original");
		}
		expect(fault.attempts).toBe(attempts);
		expect((await readdir(directory)).sort()).toEqual(["bundle", "entry.ts"]);
	},
);
