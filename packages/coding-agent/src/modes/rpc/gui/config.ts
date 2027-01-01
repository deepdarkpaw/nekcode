/**
 * `validate_config` and `reload`.
 *
 * Validation reuses the loaders the CLI uses (settings, models.json, mcp.json, nek.yaml, agent files), so a
 * diagnostic here means the same thing it means at startup. A reload refreshes settings, models.json, auth,
 * and MCP configuration; during a turn it is queued and applied when the run settles.
 */

import { join } from "node:path";
import { CONFIG_DIR_NAME } from "../../../config.ts";
import type { AgentSession } from "../../../core/agent-session.ts";
import { ModelConfig } from "../../../core/model-config.ts";
import { SettingsManager } from "../../../core/settings-manager.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "../../../core/trust-manager.ts";
import { loadMcpConfig } from "../../../extensions/mcp/config.ts";
import { loadNekConfig } from "../../../extensions/nek/config.ts";
import { discoverAgentTypes } from "../../../extensions/nek/services/agent-types.ts";
import { pathsEqual, resolvePath } from "../../../utils/paths.ts";
import type { GuiContext } from "./context.ts";
import type { RpcConfigDiagnostic, RpcReloadResult } from "./protocol.ts";
import { errorMessage } from "./response.ts";

const MODELS_FILE = "models.json";
const SETTINGS_FILE = "settings.json";

/** Whether project-local resources may be read for `cwd`, mirroring startup trust resolution. */
export function isProjectTrusted(ctx: GuiContext, cwd: string): boolean {
	const trusted = new ProjectTrustStore(ctx.agentDir).get(cwd);
	if (trusted !== null) return trusted;
	if (!hasTrustRequiringProjectResources(cwd)) return true;
	return ctx.settingsManager.getDefaultProjectTrust() === "always";
}

/** The workspace and settings a cwd-scoped GUI command may use. */
export interface GuiWorkspace {
	cwd: string;
	agentDir: string;
	settingsManager: SettingsManager;
	session?: GuiContext["session"];
}

/** Preserve session-only trust for the current directory; other directories use their stored policy. */
export function resolveGuiWorkspace(ctx: GuiContext, cwd?: string): GuiWorkspace {
	if (cwd !== undefined && (typeof cwd !== "string" || !cwd.trim() || cwd.includes("\0"))) {
		throw new Error("cwd must be a non-empty directory path");
	}
	const sessionCwd = ctx.session?.sessionManager.getCwd();
	const directory = resolvePath(cwd ?? sessionCwd ?? ctx.cwd);
	const session = sessionCwd !== undefined && pathsEqual(directory, resolvePath(sessionCwd)) ? ctx.session : undefined;
	const settingsManager =
		session?.settingsManager ??
		SettingsManager.create(directory, ctx.agentDir, { projectTrusted: isProjectTrusted(ctx, directory) });
	return { cwd: directory, agentDir: ctx.agentDir, settingsManager, session };
}

/** Split `"<path>: message"` diagnostics produced by the loaders, keeping absolute Windows paths intact. */
function splitPathMessage(message: string): { file: string; message: string } | undefined {
	const separator = message.indexOf(": ");
	if (separator <= 1) return undefined;
	return { file: resolvePath(message.slice(0, separator)), message: message.slice(separator + 2) };
}

function diagnostic(file: string, message: string, severity: "error" | "warning" = "error"): RpcConfigDiagnostic {
	return { file: resolvePath(file), severity, message };
}

/** A loader message that starts with the file it came from, attributed to that file. */
function fromLoaderMessage(message: string, fallbackFile: string): RpcConfigDiagnostic {
	const split = splitPathMessage(message);
	return split === undefined ? diagnostic(fallbackFile, message) : diagnostic(split.file, split.message);
}

/** `models.json` parse and schema errors, as reported by the config loader. */
async function validateModelsJson(agentDir: string): Promise<RpcConfigDiagnostic[]> {
	const path = join(agentDir, MODELS_FILE);
	const error = (await ModelConfig.load(path)).getError();
	return error === undefined ? [] : [diagnostic(path, error)];
}

/** Settings files, parsed and merged the way startup does; parse errors carry their scope and path. */
function validateSettings(cwd: string, agentDir: string): RpcConfigDiagnostic[] {
	const manager = SettingsManager.create(cwd, agentDir);
	const diagnostics = manager
		.drainErrors()
		.map(({ scope, path, error }) =>
			diagnostic(
				path ?? join(scope === "global" ? agentDir : join(cwd, CONFIG_DIR_NAME), SETTINGS_FILE),
				error.message,
			),
		);
	const unknownTools = manager.getUnknownDefaultTools();
	if (unknownTools.length > 0) {
		diagnostics.push(
			diagnostic(
				join(agentDir, SETTINGS_FILE),
				`defaultTools: unknown tool ${unknownTools.map((n) => `"${n}"`).join(", ")}`,
				"warning",
			),
		);
	}
	return diagnostics;
}

function validateMcp(cwd: string, agentDir: string, projectTrusted: boolean): RpcConfigDiagnostic[] {
	return loadMcpConfig({ agentDir, cwd, projectTrusted }).errors.map((message) =>
		fromLoaderMessage(message, join(agentDir, "mcp.json")),
	);
}

function validateNekConfig(cwd: string, agentDir: string, projectTrusted: boolean): RpcConfigDiagnostic[] {
	try {
		loadNekConfig(agentDir, cwd, projectTrusted);
		return [];
	} catch (error: unknown) {
		return [fromLoaderMessage(errorMessage(error), join(agentDir, "nek.yaml"))];
	}
}

function validateAgentTypes(cwd: string, agentDir: string, projectTrusted: boolean): RpcConfigDiagnostic[] {
	return discoverAgentTypes(agentDir, cwd, projectTrusted).errors.map((message) =>
		fromLoaderMessage(message, join(agentDir, "agents")),
	);
}

/** Global diagnostics plus, when `cwd` is given, the project-level files of that directory. */
export async function validateConfig(ctx: GuiContext, cwd: string | undefined): Promise<RpcConfigDiagnostic[]> {
	const diagnostics = await validateModelsJson(ctx.agentDir);
	diagnostics.push(...validateSettings(cwd ?? ctx.cwd, ctx.agentDir));
	if (cwd === undefined) {
		diagnostics.push(...validateMcp(ctx.cwd, ctx.agentDir, false));
		diagnostics.push(...validateNekConfig(ctx.cwd, ctx.agentDir, false));
		diagnostics.push(...validateAgentTypes(ctx.cwd, ctx.agentDir, false));
		return diagnostics;
	}
	const projectTrusted = isProjectTrusted(ctx, cwd);
	diagnostics.push(...validateMcp(cwd, ctx.agentDir, projectTrusted));
	diagnostics.push(...validateNekConfig(cwd, ctx.agentDir, projectTrusted));
	diagnostics.push(...validateAgentTypes(cwd, ctx.agentDir, projectTrusted));
	return diagnostics;
}

/** Diagnostics the runtime reports after a reload: settings parse errors and models.json errors. */
function runtimeDiagnostics(ctx: GuiContext): RpcConfigDiagnostic[] {
	const diagnostics = ctx.settingsManager
		.drainErrors()
		.map(({ scope, path, error }) =>
			diagnostic(
				path ?? join(scope === "global" ? ctx.agentDir : join(ctx.cwd, ".nek"), SETTINGS_FILE),
				error.message,
			),
		);
	const modelsError = ctx.modelRuntime.getError();
	if (modelsError) diagnostics.push(diagnostic(join(ctx.agentDir, MODELS_FILE), modelsError));
	return diagnostics;
}

/**
 * Reload settings, models.json, credentials, and MCP configuration.
 *
 * The session process reloads through the session, which also re-reads extensions, skills, prompts, and MCP
 * servers. The control process refreshes settings and the model runtime only.
 */
export async function reloadRuntime(ctx: GuiContext): Promise<RpcConfigDiagnostic[]> {
	if (ctx.session) await ctx.session.reload();
	else await ctx.settingsManager.reload();
	await ctx.modelRuntime.refresh({ allowNetwork: false });
	return runtimeDiagnostics(ctx);
}

/** The host can also be busy outside a run, e.g. during manual compaction. */
function waitForSessionBoundary(session: AgentSession): Promise<void> {
	return new Promise((resolve) => {
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== "agent_settled" && event.type !== "compaction_end") return;
			unsubscribe();
			resolve();
		});
	});
}

/**
 * Reload now, or coalesce requests until the current session finishes its run and deferred input.
 * A queued request is answered immediately with a validation pass.
 */
export function createReloadScheduler(
	getContext: () => GuiContext,
	isBusy: () => boolean,
): () => Promise<RpcReloadResult> {
	let running: Promise<RpcConfigDiagnostic[]> | undefined;
	const queued = new WeakSet<AgentSession>();
	const run = async (ctx: GuiContext): Promise<RpcReloadResult> => {
		running = reloadRuntime(ctx);
		try {
			return { deferred: false, diagnostics: await running };
		} finally {
			running = undefined;
		}
	};

	const runWhenIdle = async (session: AgentSession, pending: Promise<unknown> | undefined): Promise<void> => {
		try {
			// agent_settled precedes the drain of pi.sendUserMessage calls made by its handlers.
			while (pending) {
				await pending;
				if (getContext().session !== session) return;
				pending = session.pendingWorkBeforeReload();
			}
		} finally {
			queued.delete(session);
		}
		await run(getContext());
	};

	return async () => {
		// Another command may have written settings after the current reload read them.
		while (running) await running.catch(() => {});
		const ctx = getContext();
		const session = ctx.session;
		if (!session) return run(ctx);
		if (!queued.has(session)) {
			const pending = session.pendingWorkBeforeReload() ?? (isBusy() ? waitForSessionBoundary(session) : undefined);
			if (!pending) return run(ctx);
			queued.add(session);
			void runWhenIdle(session, pending).catch((error: unknown) =>
				console.error(`Deferred RPC reload failed: ${errorMessage(error)}`),
			);
		}
		return { deferred: true, diagnostics: await validateConfig(ctx, undefined) };
	};
}
