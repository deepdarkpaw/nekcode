import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ModelConfig } from "../src/core/model-config.ts";
import { validateThemeJson } from "../src/modes/interactive/theme/theme-json.ts";

it("keeps models.json open and reports missing and mistyped fields without coercion", async () => {
	const dir = await mkdtemp(join(tmpdir(), "nek-schema-"));
	try {
		const path = join(dir, "models.json");
		await writeFile(path, JSON.stringify({ providers: { "a/b": { models: [{ maxTokens: "20" }] } } }));
		const error = (await ModelConfig.load(path)).getError();
		expect(error).toContain("providers.a/b.models.0.id: missing");
		expect(error).toContain("providers.a/b.models.0.maxTokens: expected number, got string");
		await writeFile(path, JSON.stringify({ providers: { local: { extra: true, models: [{ id: "m" }] } } }));
		expect((await ModelConfig.load(path)).getProvider("local")).toMatchObject({ extra: true });
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

it("groups missing theme colors and names the path of unrelated errors", () => {
	const validate = () => validateThemeJson("fixture", { name: 1, colors: {} });
	expect(validate).toThrow(/Missing required color tokens:[\s\S]*- accent/);
	expect(validate).toThrow("/name: expected string, got integer");
});
