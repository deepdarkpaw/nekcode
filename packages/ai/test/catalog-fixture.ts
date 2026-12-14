import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Api, Model } from "../src/types.ts";

/** Exercise the actual generator's overrides even for endpoints no longer in the live models.dev feed. */
export function generateCatalogFixture(
	provider: string,
	models: Record<string, object>,
	additionalSources: Record<string, { models: Record<string, object> }> = {},
): Record<string, Model<Api>> {
	const root = mkdtempSync(join(tmpdir(), "pi-test-catalog-"));
	try {
		const preload = join(root, "fetch.mjs");
		writeFileSync(
			preload,
			`const catalog = ${JSON.stringify({ ...additionalSources, [provider]: { models } })};\n` +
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

/** Exercise the retired plan IDs and their separate API pricing source through the real generator. */
export function historicalZaiModels(): Record<string, Model<"openai-completions">> {
	const base = { tool_call: true, reasoning: true, limit: { context: 1_000_000, output: 131072 } };
	const glm52 = { ...base, reasoning_options: [{ type: "effort", values: ["high", "max"] }] };
	const models = generateCatalogFixture(
		"zai",
		{ "glm-5.2": { cost: { input: 1.4, output: 4.4, cache_read: 0.26 } } },
		{
			"zai-coding-plan": {
				models: {
					"glm-4.7": base,
					"glm-5-turbo": base,
					"glm-5.2": glm52,
					"glm-5.2-highspeed": glm52,
					"glm-5.3-highspeed": base,
				},
			},
		},
	);
	if (Object.values(models).some((model) => model.api !== "openai-completions"))
		throw new Error("Unexpected Z.AI API");
	return models as Record<string, Model<"openai-completions">>;
}
