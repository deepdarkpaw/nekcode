import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it("gets provider and image ids without payload I/O, then reads only the addressed synchronous catalogs", () => {
	const script = `
		import { registerHooks } from 'node:module'; import assert from 'node:assert/strict';
		const reads=[];
		registerHooks({ load(url, ctx, next) { const m=/\\/providers\\/data\\/([^./]+)\\.json$/.exec(url); if (m) reads.push(m[1]); return next(url, ctx); } });
		const compat = await import('@earendil-works/pi-ai/compat');
		const all = await import('@earendil-works/pi-ai/providers/all');
		const models = all.builtinModels();
		assert.ok(compat.getProviders().includes('anthropic')); assert.ok(compat.getImageProviders().includes('openrouter'));
		assert.deepEqual(reads, []);
		const m = compat.getModel('anthropic', 'claude-sonnet-4-6'); assert.ok(m.contextWindow > 0);
		assert.equal(models.getModel('anthropic', m.id), m); assert.deepEqual(structuredClone(m), m);
		assert.deepEqual(reads, ['anthropic']);
		const image = compat.getImageModels('openrouter')[0]; assert.equal(compat.getImageModel('openrouter',image.id), image);
		assert.equal(all.getBuiltinImageModel('openrouter',image.id), image);
		const classifier = all.getBuiltinClassifierModels('typesafe')[0]; assert.equal(all.getBuiltinClassifierModel('typesafe',classifier.id),classifier);
		assert.deepEqual(reads, ['anthropic','openrouter','typesafe']);`;
	const resolver = new URL("../../coding-agent/src/experimental/source-resolver.ts", import.meta.url).href;
	const result = spawnSync(process.execPath, ["--import", resolver, "--input-type=module", "--eval", script], {
		encoding: "utf8",
	});
	expect(result.status, result.stderr).toBe(0);
});
