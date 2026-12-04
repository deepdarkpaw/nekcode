import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// Check real ESM loading, not just the spelling of an import. The GUI probe is on the RPC entry graph.
describe("optional command modules", () => {
	it("does not load optional Markdown renderers for prose, but renders the first diagram and formula synchronously", () => {
		const src = new URL("../src/", import.meta.url);
		const code = `
			import { registerHooks } from 'node:module';
			const loaded = new Set();
			registerHooks({ load(url, ctx, next) { if (url.endsWith('/tui/src/latex.ts')) loaded.add('latex'); if (url.includes('/node_modules/grok-mermaid/')) loaded.add('mermaid'); return next(url, ctx); } });
			const { renderLatex } = await import('@earendil-works/pi-tui');
			const { createMermaidMarkdownTransformer } = await import(${JSON.stringify(new URL("modes/interactive/components/mermaid.ts", src).href)});
			const transform = createMermaidMarkdownTransformer({getMode: () => 'final'});
			const ctx = {messageType:'assistant',availableWidth:100,isStreaming:false};
			transform('plain prose', ctx); const eager = [...loaded];
			const math = renderLatex('x^2');
			const diagram = transform('~~~mermaid\\nflowchart LR\\nA --> B\\n~~~',ctx);
			console.log(JSON.stringify({eager,loaded:[...loaded],math,diagram}));`;
		const child = spawnSync(
			process.execPath,
			["--import", new URL("experimental/source-resolver.ts", src).href, "--input-type=module", "--eval", code],
			{ encoding: "utf8" },
		);
		expect(child.status, child.stderr).toBe(0);
		expect(JSON.parse(child.stdout)).toEqual({
			eager: [],
			loaded: ["latex", "mermaid"],
			math: "x²",
			diagram: expect.stringContaining("───▶"),
		});
	});
	it("does not load YAML for plain prose or imports of config and plan storage", () => {
		const src = new URL("../src/", import.meta.url);
		const code = `
			import { registerHooks } from 'node:module';
			let loaded = false;
			registerHooks({load(url, ctx, next) { if (url.includes('/node_modules/yaml/')) loaded = true; return next(url, ctx); }});
			const src=${JSON.stringify(src.href)};
			const { parseFrontmatter } = await import(src+'utils/frontmatter.ts'); await import(src+'extensions/nek/config.ts'); await import(src+'extensions/nek/services/plan-store.ts');
			parseFrontmatter('prose'); const eager=loaded;
			const { frontmatter }=parseFrontmatter('---\\na: &key [1, 2]\\nb: *key\\n---\\nbody');
			console.log(JSON.stringify({eager,loaded,frontmatter}));`;
		const result = spawnSync(
			process.execPath,
			["--import", new URL("experimental/source-resolver.ts", src).href, "--input-type=module", "--eval", code],
			{ encoding: "utf8" },
		);
		expect(result.status, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({ eager: false, loaded: true, frontmatter: { a: [1, 2], b: [1, 2] } });
	});
	it("does not evaluate TypeBox for the CLI, RPC or interactive host without external extensions", () => {
		const src = new URL("../src/", import.meta.url);
		const code = `
			import { registerHooks } from 'node:module';
			const hits = [];
			registerHooks({ load(url, ctx, next) { if (url.includes('/node_modules/typebox/')) hits.push(url); return next(url, ctx); } });
			const src = ${JSON.stringify(src.href)};
			await import(src + 'main.ts'); await import(src + 'modes/rpc/rpc-mode.ts');
			await import(src + 'modes/interactive/interactive-mode.ts');
			const { loadExtensions } = await import(src + 'core/extensions/loader.ts');
			await loadExtensions([], process.cwd()); console.log(JSON.stringify(hits));`;
		const child = spawnSync(
			process.execPath,
			["--import", new URL("experimental/source-resolver.ts", src).href, "--input-type=module", "--eval", code],
			{ encoding: "utf8", env: { ...process.env, NEK_OFFLINE: "1" } },
		);
		expect(child.status, child.stderr).toBe(0);
		expect(JSON.parse(child.stdout)).toEqual([]);
	});
	it("loads the MCP runtime, MCP command and updater only on demand", () => {
		const src = new URL("../src/", import.meta.url);
		const code = `
			import { registerHooks } from 'node:module';
			const src = ${JSON.stringify(src.href)};
			const watched = ['extensions/mcp/runtime.ts', 'extensions/mcp/cli.ts', 'cli/update.ts'];
			const loaded = [];
			registerHooks({ load(url, ctx, next) { for (const path of watched) if (url === src + path) loaded.push(path); return next(url, ctx); } });
			await import(src + 'main.ts'); await import(src + 'modes/rpc/gui/probes.ts');
			const eager = [...loaded];
			await (await import(src + 'extensions/mcp/runtime.lazy.ts')).loadMcpRuntime();
			await (await import(src + 'extensions/mcp/cli.lazy.ts')).loadMcpCommand();
			await (await import(src + 'cli/update.lazy.ts')).loadUpdateCommand();
			console.log(JSON.stringify({ eager, loaded }));`;
		const child = spawnSync(
			process.execPath,
			["--import", new URL("experimental/source-resolver.ts", src).href, "--input-type=module", "--eval", code],
			{ encoding: "utf8", env: { ...process.env, NEK_OFFLINE: "1" } },
		);
		expect(child.status, child.stderr).toBe(0);
		expect(JSON.parse(child.stdout)).toEqual({
			eager: [],
			loaded: ["extensions/mcp/runtime.ts", "extensions/mcp/cli.ts", "cli/update.ts"],
		});
	});
});
