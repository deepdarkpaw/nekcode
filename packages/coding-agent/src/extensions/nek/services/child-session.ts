import { join } from "node:path";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "../../../core/agent-session.ts";
import type { ExtensionContext, ExtensionFactory } from "../../../core/extensions/types.ts";
import { splitProviderPrefix } from "../../../core/model-reference.ts";
import { DefaultResourceLoader } from "../../../core/resource-loader.ts";
import { createAgentSession } from "../../../core/sdk.ts";
import { buildSessionContext, type SessionEntry } from "../../../core/session-entries.ts";
import { readSessionFileEntries } from "../../../core/session-listing.ts";
import { SessionManager } from "../../../core/session-manager.ts";
import { FileSettingsStorage, SettingsManager, type SettingsStorage } from "../../../core/settings-manager.ts";
import type { AgentType } from "../types.ts";
import { READ_ONLY_TOOL_NAMES } from "./agent-types.ts";

/** Directory of child session files below the parent session directory. */
export const SUBAGENT_SESSION_DIR = "subagents";

/**
 * Messages of a saved child session, read from its file without opening the session: the context of its last entry,
 * as the open session's `messages` hold it.
 */
export function readChildTranscript(sessionFile: string): AgentMessage[] {
	const entries = readSessionFileEntries(sessionFile).filter(
		(entry): entry is SessionEntry => entry.type !== "session",
	);
	return buildSessionContext(entries, entries.at(-1)?.id ?? null).messages;
}

/** Everything one in-process child session needs; the caller resolves the model first. */
export interface ChildSessionSpec {
	parentCtx: ExtensionContext;
	type: AgentType;
	/** Undefined when resuming: the child restores the model and thinking level from its session file. */
	model: Model<Api> | undefined;
	thinkingLevel: ThinkingLevel | undefined;
	/** Plan mode and readonly agent types force the explore tool allowlist. */
	forceReadonly: boolean;
	agentDir: string;
	/** The nek extension in subagent role (todo_write and the subagent prompts; never subagent/await). */
	extension: ExtensionFactory;
	/** Session file of a previous child run to continue. */
	resumeFile?: string;
}

/** Tool allowlist of a child: the explore set when read-only is forced, else the type's own tools. */
export function childToolNames(type: AgentType, forceReadonly: boolean): string[] {
	const tools = forceReadonly ? [...READ_ONLY_TOOL_NAMES] : [...type.tools];
	return tools.filter((toolName) => !type.disallowedTools.includes(toolName));
}

/**
 * Create one in-process child session (plan.md section 7.4): a read-only settings manager, a resource loader with only
 * the nek subagent extension, and the parent's ModelRuntime so auth is shared. The child has its own read-state store restored
 * from its own transcript; the parent's read records are not inherited. The registry owns the session's lifetime.
 */
export async function createChildSession(spec: ChildSessionSpec): Promise<AgentSession> {
	const cwd = spec.parentCtx.cwd;
	const projectTrusted = spec.parentCtx.isProjectTrusted();
	const settingsManager = SettingsManager.fromStorage(readOnlySettingsStorage(cwd, spec.agentDir), { projectTrusted });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: spec.agentDir,
		settingsManager,
		noExtensions: true,
		extensionFactories: [{ name: "nek", factory: spec.extension, hidden: true }],
		appendSystemPrompt: [],
	});
	// Trust was inherited from the parent, so there is no pre-trust decision to make.
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir: spec.agentDir,
		modelRuntime: spec.parentCtx.modelRegistry.modelRuntime,
		model: limitContextWindow(spec.model, spec.type.contextWindow),
		thinkingLevel: spec.thinkingLevel,
		tools: childToolNames(spec.type, spec.forceReadonly),
		resourceLoader,
		sessionManager: createChildSessionManager(spec),
		settingsManager,
	});
	if (!spec.model && spec.type.contextWindow && session.model) {
		session.agent.state.model = limitContextWindow(session.model, spec.type.contextWindow) ?? session.model;
	}
	await session.bindExtensions({ mode: "print" });
	return session;
}

/** Resume a child session file, else persist below the parent's session dir, else stay in memory like the parent. */
function createChildSessionManager(spec: ChildSessionSpec): SessionManager {
	const cwd = spec.parentCtx.cwd;
	if (spec.resumeFile) return SessionManager.open(spec.resumeFile);
	const parentFile = spec.parentCtx.sessionManager.getSessionFile();
	if (!parentFile) return SessionManager.inMemory(cwd);
	const dir = join(spec.parentCtx.sessionManager.getSessionDir(), SUBAGENT_SESSION_DIR);
	return SessionManager.create(cwd, dir, { parentSession: parentFile });
}

/** Settings storage that reads the real settings.json but discards every write, so a child cannot persist settings. */
function readOnlySettingsStorage(cwd: string, agentDir: string): SettingsStorage {
	const file = new FileSettingsStorage(cwd, agentDir);
	return {
		readSettings: (scope) => file.readSettings(scope),
		withLock: (scope, fn) =>
			file.withLock(scope, (current) => {
				fn(current);
				return undefined;
			}),
	};
}

/** Apply a preset context cap without changing provider/model identity. */
function limitContextWindow(model: Model<Api> | undefined, limit: number | undefined): Model<Api> | undefined {
	if (!model || !limit || model.contextWindow <= limit) return model;
	return { ...model, contextWindow: limit };
}

/** Model reference as the subagent tool and the error messages spell it. */
export function modelRef(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

/** Selected child model and an explicit notice when an unavailable choice was replaced by the parent model. */
export interface ChildModelSelection {
	model: Model<Api>;
	warning?: string;
}

/** Resolve a configured model, or inherit the usable parent model with a notice instead of blocking delegation. */
export function resolveChildModel(spec: string | undefined, ctx: ExtensionContext): ChildModelSelection {
	const inherit = (): Model<Api> => {
		if (!ctx.model || !ctx.modelRegistry.hasConfiguredAuth(ctx.model)) {
			throw new Error("The parent session has no usable model to inherit.");
		}
		return ctx.model;
	};
	const value = spec?.trim();
	if (!value || value === "inherit") return { model: inherit() };
	const ref = splitProviderPrefix(value, (id) => ctx.modelRegistry.getProvider(id)?.id, "exact");
	const model = ref && ctx.modelRegistry.find(ref.provider, ref.modelText);
	if (model && ctx.modelRegistry.hasConfiguredAuth(model)) return { model };
	const parent = inherit();
	return {
		model: parent,
		warning: `Model "${value}" is not available or has no configured credentials; using parent model ${modelRef(parent)}.`,
	};
}
