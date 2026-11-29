import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Api, Model } from "../src/types.ts";

/** Exercise the actual generator's overrides even for endpoints no longer in the live models.dev feed. */
export function generateCatalogFixture(provider: string, models: Record<string, object>): Record<string, Model<Api>> {
	const root = mkdtempSync(join(tmpdir(), "pi-test-catalog-"));
	try {
		const preload = join(root, "fetch.mjs");
		writeFileSync(
			preload,
			`const catalog = ${JSON.stringify({ [provider]: { models } })};\n` +
				`globalThis.fetch = async input => { if (String(input) === "https://models.dev/api.json") return Response.json(catalog); throw new Error("offline catalog fixture"); };\n`,
		);
		execFileSync(
			process.execPath,
			["--import", pathToFileURL(preload).href, "scripts/generate-models.ts", "--json-only", "--json-output", root],
			{
				cwd: fileURLToPath(new URL("..", import.meta.url)),
				encoding: "utf8",
				timeout: 20_000,
				stdio: "pipe",
			},
		);
		return JSON.parse(readFileSync(join(root, "providers", `${provider}.json`), "utf8"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
