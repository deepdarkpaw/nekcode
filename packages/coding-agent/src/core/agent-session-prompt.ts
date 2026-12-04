/**
 * Pure system-prompt and request-projection planning used by `AgentSession`: prompt sections,
 * tool snippet/guideline normalization, base and per-run prompt options, project instructions
 * insertion, and forced-prompt projection. Inputs are passed in; nothing here reads session state.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, type SystemMessage } from "@earendil-works/pi-ai";
import type { PromptSection } from "./durable/registry.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import {
	buildSystemPromptSections,
	type NormalizedBuildSystemPromptOptions,
	normalizeBuildSystemPromptOptions,
	renderProjectInstructions,
} from "./system-prompt.ts";

/** The structured prompt sections the transcript records; a forced prompt only shapes requests. */
export function promptSections(options: NormalizedBuildSystemPromptOptions): PromptSection[] {
	return Object.entries(buildSystemPromptSections(options)).map(([key, value]) => ({ key, value }));
}

/** A tool's prompt snippet collapsed to one line, or undefined when empty. */
export function normalizePromptSnippet(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const oneLine = text
		.replace(/[\r\n]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return oneLine.length > 0 ? oneLine : undefined;
}

/** A tool's prompt guidelines trimmed and deduplicated, in order. */
export function normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
	if (!guidelines || guidelines.length === 0) {
		return [];
	}

	const unique = new Set<string>();
	for (const guideline of guidelines) {
		const normalized = guideline.trim();
		if (normalized.length > 0) {
			unique.add(normalized);
		}
	}
	return Array.from(unique);
}

/** Inputs of the session's base system prompt. */
export interface BaseSystemPromptInputs {
	readonly cwd: string;
	/** Selected tool names; names missing from the registry are dropped. */
	readonly toolNames: readonly string[];
	readonly registeredToolNames: Iterable<string>;
	readonly isRegistered: (name: string) => boolean;
	readonly toolPromptSnippets: ReadonlyMap<string, string>;
	readonly toolPromptGuidelines: ReadonlyMap<string, string[]>;
	readonly resourceLoader: Pick<
		ResourceLoader,
		"getSystemPrompt" | "getAppendSystemPrompt" | "getSkills" | "getAgentsFiles"
	>;
}

/** The base prompt options from the loaded resources and the registered tools. */
export function buildBaseSystemPromptOptions(inputs: BaseSystemPromptInputs): NormalizedBuildSystemPromptOptions {
	const validToolNames = inputs.toolNames.filter((name) => inputs.isRegistered(name));
	const toolSnippets: Record<string, string> = {};
	for (const name of inputs.registeredToolNames) {
		const snippet = inputs.toolPromptSnippets.get(name);
		if (snippet) toolSnippets[name] = snippet;
	}

	const loader = inputs.resourceLoader;
	const loaderAppendSystemPrompt = loader.getAppendSystemPrompt();
	const appendSystemPrompt = loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : "";

	return normalizeBuildSystemPromptOptions({
		cwd: inputs.cwd,
		skills: loader.getSkills().skills,
		contextFiles: loader.getAgentsFiles().agentsFiles,
		customPrompt: loader.getSystemPrompt(),
		appendSystemPrompt,
		selectedTools: validToolNames,
		toolSnippets,
		toolGuidelines: Object.fromEntries(inputs.toolPromptGuidelines),
	});
}

/**
 * A run's prompt options after the active tools changed: the run's own `before_agent_start`
 * options with the new selection, layering its snippets/guidelines over the base ones.
 */
export function runPromptOptionsForTools(
	runOptions: NormalizedBuildSystemPromptOptions,
	baseOptions: NormalizedBuildSystemPromptOptions,
	selectedTools: string[],
): NormalizedBuildSystemPromptOptions {
	return normalizeBuildSystemPromptOptions({
		...runOptions,
		selectedTools,
		toolSnippets: { ...baseOptions.toolSnippets, ...runOptions.toolSnippets },
		toolGuidelines: { ...baseOptions.toolGuidelines, ...runOptions.toolGuidelines },
	});
}

/**
 * Renders the `<project_instructions>` text again only when the files changed: every request of a
 * run sends the same files. Compared by path and content, since prompt options are shared with
 * extensions and mutable.
 */
export class ProjectInstructionsRenderer {
	private cached?: { files: { path: string; content: string }[]; text: string | undefined };

	render(contextFiles: ReadonlyArray<{ path: string; content: string }>): string | undefined {
		const cached = this.cached;
		if (
			cached !== undefined &&
			cached.files.length === contextFiles.length &&
			cached.files.every(
				(file, index) => file.path === contextFiles[index]!.path && file.content === contextFiles[index]!.content,
			)
		)
			return cached.text;
		const text = renderProjectInstructions(contextFiles);
		this.cached = { files: contextFiles.map(({ path, content }) => ({ path, content })), text };
		return text;
	}
}

/**
 * Inserts the project instructions message right after the leading system message of one request.
 * It is request-only, never persisted, and identical across the session's requests, so it extends
 * the cached prefix.
 */
export function insertProjectInstructions(messages: AgentMessage[], text: string): AgentMessage[] {
	const index = messages[0]?.role === "system" ? 1 : 0;
	const instructions: AgentMessage = {
		role: "user",
		content: [{ type: "text", text }],
		timestamp: messages[0]?.timestamp ?? 0,
	};
	return [...messages.slice(0, index), instructions, ...messages.slice(index)];
}

/**
 * Sends a forced prompt as the provider's leading system prompt without recording it: the system
 * messages collapse into one head holding the forced text and the current tools.
 */
export function projectForcedPrompt(messages: AgentMessage[], forced: string | undefined): AgentMessage[] {
	if (forced === undefined) return messages;
	const current = getCurrentSystemMessage(messages);
	const head: SystemMessage = {
		role: "system",
		content: forced,
		...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
		timestamp: current?.timestamp ?? Date.now(),
	};
	return [head, ...messages.filter((message) => message.role !== "system")];
}
