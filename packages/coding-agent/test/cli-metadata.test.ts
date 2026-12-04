import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_NAME, NEK_VERSION, VERSION } from "../src/config.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const resolver = new URL("../src/experimental/source-resolver.ts", import.meta.url).href;
const guard = `import { registerHooks } from 'node:module'; registerHooks({ load(url, context, next) { if (url.endsWith('/coding-agent/src/main.ts')) throw Error('unexpected main import'); return next(url, context); } });`;

function run(args: string[], metadataOnly: boolean) {
	const dir = mkdtempSync(join(tmpdir(), "nek-cli-metadata-"));
	try {
		return spawnSync(
			process.execPath,
			[
				...(metadataOnly ? ["--import", `data:text/javascript,${encodeURIComponent(guard)}`] : []),
				"--import",
				resolver,
				cli,
				...args,
			],
			{
				cwd: dir,
				env: { ...process.env, NEK_OFFLINE: "1", NEK_CODING_AGENT_DIR: dir },
				encoding: "utf8",
				timeout: 20_000,
			},
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("CLI metadata fast path", () => {
	it.each(["--version", "-v"])("prints %s without importing main", (flag) => {
		const child = run([flag], true);
		expect(child.status, child.stderr).toBe(0);
		expect(child.stdout.trim()).toBe(`${APP_NAME} ${NEK_VERSION} (pi ${VERSION})`);
	});
	it("runs gui-info and its own argument validation without importing main", () => {
		const ok = run(["gui-info", "--json"], true);
		expect(ok.status, ok.stderr).toBe(0);
		expect(JSON.parse(ok.stdout)).toMatchObject({ nekVersion: NEK_VERSION, piVersion: VERSION });
		const invalid = run(["gui-info", "--version"], true);
		expect(invalid.status).toBe(1);
		expect(invalid.stderr).toContain("accepts no arguments except --json");
	});
	it.each(["--help", "--list-models"])("keeps %s on the extension-aware main path", (flag) => {
		const child = run([flag], true);
		expect(child.status).toBe(1);
		expect(child.stderr).toContain("unexpected main import");
	});
	it("still rejects invalid mixed flags before printing a version", () => {
		const invalid = run(["--version", "--mode", "invalid"], false);
		expect(invalid.status).toBe(1);
		expect(invalid.stderr).toContain('Invalid mode "invalid"');
		expect(invalid.stdout).toBe("");
	});
});
