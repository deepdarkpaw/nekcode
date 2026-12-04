import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME } from "../src/config.ts";
import type { AgentSession } from "../src/core/agent-session.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import { ImplicitProjectTrust } from "../src/modes/shared/notices.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A project with trust-requiring resources and an empty agent dir. */
function fixture(trusted = true) {
	const cwd = mkdtempSync(join(tmpdir(), "nek-notice-cwd-"));
	const agentDir = mkdtempSync(join(tmpdir(), "nek-notice-agent-"));
	dirs.push(cwd, agentDir);
	mkdirSync(join(cwd, CONFIG_DIR_NAME, "extensions"), { recursive: true });
	const session = {
		sessionManager: { getCwd: () => cwd },
		settingsManager: { isProjectTrusted: () => trusted },
	} as unknown as AgentSession;
	const showWarning = vi.fn();
	const host = { session: () => session, showWarning, agentDir: () => agentDir };
	return { cwd, agentDir, host, showWarning };
}

describe("ImplicitProjectTrust", () => {
	it("saves the trust decision on the first reload of the implicitly trusted project, once", () => {
		const { cwd, agentDir, host } = fixture();
		const trust = new ImplicitProjectTrust(cwd, host);
		expect(trust.saveAfterReload()).toBe(true);
		expect(new ProjectTrustStore(agentDir).get(cwd)).toBe(true);
		expect(trust.saveAfterReload()).toBe(false);
	});

	it("does nothing for another project or an untrusted one", () => {
		const other = fixture();
		expect(new ImplicitProjectTrust("/elsewhere", other.host).saveAfterReload()).toBe(false);
		const untrusted = fixture(false);
		expect(new ImplicitProjectTrust(untrusted.cwd, untrusted.host).saveAfterReload()).toBe(false);
		expect(new ProjectTrustStore(untrusted.agentDir).get(untrusted.cwd)).toBeNull();
	});
});
