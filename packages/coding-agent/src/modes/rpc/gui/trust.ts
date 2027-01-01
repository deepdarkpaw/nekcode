/**
 * Project trust commands: the stored decision plus the project resources that need trust.
 *
 * `set_project_trust` writes the same store as `/trust` (`<agentDir>/trust.json`), so a decision made from the
 * GUI applies to the terminal and vice versa.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "../../../config.ts";
import { projectSkillRoots } from "../../../core/resource-discovery/skill-files.ts";
import { ProjectTrustStore } from "../../../core/trust-manager.ts";
import { canonicalizePath, resolvePath } from "../../../utils/paths.ts";
import type { GuiContext } from "./context.ts";
import type { RpcProjectTrust, RpcProjectTrustResource } from "./protocol.ts";

/** Project entries whose presence makes the project need a trust decision. */
const TRUST_RESOURCES: ReadonlyArray<{ name: string; kind: RpcProjectTrustResource["kind"]; directory?: boolean }> = [
	{ name: "settings.json", kind: "settings" },
	{ name: "mcp.json", kind: "mcp" },
	{ name: "extensions", kind: "extensions", directory: true },
	{ name: "prompts", kind: "prompts", directory: true },
	{ name: "themes", kind: "themes", directory: true },
	{ name: "agents", kind: "agents", directory: true },
	{ name: "SYSTEM.md", kind: "system_prompt" },
	{ name: "APPEND_SYSTEM.md", kind: "system_prompt" },
];

/** Report protected paths without opening any project files. */
export function listTrustResources(cwd: string): RpcProjectTrustResource[] {
	const resources: RpcProjectTrustResource[] = [];
	const root = canonicalizePath(resolvePath(cwd));
	const configDir = join(root, CONFIG_DIR_NAME);
	for (const entry of TRUST_RESOURCES) {
		const path = join(configDir, entry.name);
		if (existsSync(path)) resources.push({ kind: entry.kind, path });
	}
	for (const { dir } of projectSkillRoots(root)) {
		if (existsSync(dir)) resources.push({ kind: "skills", path: dir });
	}
	return resources;
}

/** Decision, fallback policy, and existing project resources for one directory. */
export function getProjectTrust(ctx: GuiContext, cwd: string): RpcProjectTrust {
	const resolved = resolvePath(cwd);
	return {
		cwd: resolved,
		trusted: new ProjectTrustStore(ctx.agentDir).get(resolved),
		defaultProjectTrust: ctx.settingsManager.getDefaultProjectTrust(),
		resources: listTrustResources(resolved),
	};
}

/** Store a trust decision for a directory, as `/trust` does. */
export function setProjectTrust(ctx: GuiContext, cwd: string, trusted: boolean): void {
	new ProjectTrustStore(ctx.agentDir).set(resolvePath(cwd), trusted);
}
