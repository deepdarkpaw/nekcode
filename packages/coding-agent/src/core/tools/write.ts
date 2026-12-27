import type { AgentTool } from "@earendil-works/pi-agent-core";
import { openObject } from "@earendil-works/pi-ai/utils/schema-builders";
import { type Static, str } from "@earendil-works/pi-schema";
import { mkdir as fsMkdir, stat as fsStat } from "fs/promises";
import { dirname } from "path";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { atomicWriteFileAsync } from "./atomic-write.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { resolveToCwd } from "./path-utils.ts";
import { createReadStateStore, type ReadStateStore } from "./read-state.ts";
import { writeRenderers } from "./renderers/write.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const writeSchema = openObject({
	path: str({ description: "Path to the file to write (relative or absolute)" }),
	content: str({ description: "Content to write to the file" }),
});

export const writeToolSystemPromptContribution = {
	snippet: "Create or overwrite files",
	guidelines: [
		"Use write only for new files or complete rewrites. Overwriting an existing file requires reading it first with read or a recognized shell read such as cat.",
	],
} as const;

export type WriteToolInput = Static<typeof writeSchema>;

/**
 * Pluggable operations for the write tool.
 * Override these to delegate file writing to remote systems (for example SSH).
 */
export interface WriteOperations {
	/** Write content to a file */
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	/** Create directory recursively */
	mkdir: (dir: string) => Promise<void>;
}

const defaultWriteOperations: WriteOperations = {
	writeFile: (path, content) => atomicWriteFileAsync(path, content, { encoding: "utf-8" }),
	mkdir: (dir) => fsMkdir(dir, { recursive: true }).then(() => {}),
};

export interface WriteToolOptions {
	/** Custom operations for file writing. Default: local filesystem */
	operations?: WriteOperations;
	/** Read state checked before overwriting an existing file; supplied by the tool set. */
	readState?: ReadStateStore;
}

export function createWriteToolDefinition(
	cwd: string,
	options?: WriteToolOptions,
): ToolDefinition<typeof writeSchema, undefined> {
	const ops = options?.operations ?? defaultWriteOperations;
	const readState = options?.readState ?? createReadStateStore();
	return {
		name: "write",
		label: "write",
		description:
			"Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Overwriting an existing file requires reading it first with read or a recognized shell read such as cat. Automatically creates parent directories.",
		promptSnippet: writeToolSystemPromptContribution.snippet,
		promptGuidelines: [...writeToolSystemPromptContribution.guidelines],
		parameters: writeSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(
			_toolCallId,
			{ path, content }: { path: string; content: string },
			signal?: AbortSignal,
			_onUpdate?,
			ctx?: ExtensionContext,
		) {
			const absolutePath = resolveToCwd(path, ctx?.cwd || cwd);
			const dir = dirname(absolutePath);
			return withFileMutationQueue(absolutePath, async () => {
				// Do not reject from an abort event listener here: that would release the
				// mutation queue while an in-flight filesystem operation may still finish.
				// Checking signal.aborted after each await observes the same aborts while
				// keeping the queue locked until the current operation has settled.
				const throwIfAborted = (): void => {
					if (signal?.aborted) throw new Error("Operation aborted");
				};

				throwIfAborted();
				let existing = false;
				try {
					const fileStat = await fsStat(absolutePath);
					existing = !fileStat.isDirectory();
				} catch (error) {
					if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"))
						throw error;
				}
				if (existing && !readState.get(absolutePath)) {
					throw new Error("File has not been read yet. Read it first before overwriting it.");
				}

				// Create parent directories if needed.
				await ops.mkdir(dir);
				throwIfAborted();

				// Write the file contents.
				await ops.writeFile(absolutePath, content);
				const updatedStat = await fsStat(absolutePath);
				readState.set(absolutePath, {
					content: content.replaceAll("\r\n", "\n"),
					timestamp: Math.floor(updatedStat.mtimeMs),
					offset: undefined,
					limit: undefined,
				});
				throwIfAborted();

				return {
					content: [{ type: "text", text: `Successfully wrote to ${path}` }],
					details: undefined,
				};
			});
		},
		...writeRenderers,
	};
}

export function createWriteTool(cwd: string, options?: WriteToolOptions): AgentTool<typeof writeSchema> {
	return wrapToolDefinition(createWriteToolDefinition(cwd, options));
}
