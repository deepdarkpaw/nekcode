import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// Check real ESM loading, not just the spelling of an import. The GUI probe is on the RPC entry graph.
describe("optional command modules", () => {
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
