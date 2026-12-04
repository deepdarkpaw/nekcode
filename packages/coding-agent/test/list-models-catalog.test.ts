import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("lists a credentialed provider's local catalog offline", () => {
	const temp = mkdtempSync(join(tmpdir(), "nek-list-models-"));
	try {
		const src = new URL("../src/", import.meta.url);
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				new URL("experimental/source-resolver.ts", src).href,
				fileURLToPath(new URL("cli.ts", src)),
				"--list-models",
				"claude-sonnet-4-6",
			],
			{
				cwd: temp,
				env: {
					PATH: process.env.PATH,
					SystemRoot: process.env.SystemRoot,
					HOME: temp,
					USERPROFILE: temp,
					TEMP: temp,
					TMP: temp,
					NEK_CODING_AGENT_DIR: temp,
					NEK_OFFLINE: "1",
					ANTHROPIC_API_KEY: "offline-fixture",
					NO_COLOR: "1",
				},
				encoding: "utf8",
				timeout: 30000,
			},
		);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/anthropic\s+claude-sonnet-4-6\s+\S+/);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});
