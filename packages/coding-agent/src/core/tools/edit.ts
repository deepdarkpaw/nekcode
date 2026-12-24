import type { Stats } from "node:fs";
import { constants } from "node:fs";
import { access as fsAccess, readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { openObject, stringLiteral } from "@earendil-works/pi-ai/utils/schema-builders";
import { bool, opt, type Static, str, union } from "@earendil-works/pi-schema";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { atomicWriteFileAsync } from "./atomic-write.ts";
import { type EditDiff, generateEditDiff } from "./edit-diff.ts";
import { applyReplacementsToOriginal, applyTextReplacements } from "./edit-replacements.ts";
import { getEditReplacements, validateEditText } from "./edit-validate.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { decodeFileText } from "./file-text.ts";
import { resolveToCwd } from "./path-utils.ts";
import { createReadStateStore, type ReadStateStore } from "./read-state.ts";
import { type EditRenderState, editRenderers } from "./renderers/edit.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const editSchema = openObject({
	file_path: str({ description: "The absolute path to the file to modify" }),
	old_string: str({ description: "The text to replace" }),
	new_string: str({ description: "The text to replace it with (must be different from old_string)" }),
	replace_all: opt(
		union([bool(), stringLiteral("true"), stringLiteral("false")], {
			description: "Replace all occurrences of old_string (default false)",
		}),
	),
});

export const editToolSystemPromptContribution = {
	snippet: "Replace exact text in a file (old_string to new_string, optional replace_all)",
	guidelines: ["Use edit to change existing files, not sed, awk, or shell redirection"],
} as const;

export type EditToolInput = Static<typeof editSchema>;

/** Display-oriented result details for one file edit. */
export interface EditToolDetails {
	/** Display-oriented diff of the changes made. */
	diff: string;
	/** Standard unified patch of the changes made. */
	patch: string;
	/** Line number of the first change in the new file. */
	firstChangedLine?: number;
}

/** Pluggable operations for file editing. */
export interface EditOperations {
	/** Read file contents as bytes. */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Write content to a file, with cancellation when supported. */
	writeFile: (absolutePath: string, content: string, encoding: BufferEncoding, signal?: AbortSignal) => Promise<void>;
	/** Check if file is readable and writable. */
	access: (absolutePath: string) => Promise<void>;
}

const defaultEditOperations: EditOperations = {
	readFile: (path) => fsReadFile(path),
	writeFile: (path, content, encoding, signal) => atomicWriteFileAsync(path, content, { encoding, signal }),
	access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
};

/** Options for the edit tool. */
export interface EditToolOptions {
	/** Custom filesystem operations. */
	operations?: EditOperations;
	/** Read state updated after successful edits and shared with write. */
	readState?: ReadStateStore;
}

function isMissingFileError(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function normalizeReplaceAll(value: boolean | "true" | "false" | undefined): boolean {
	return value === true || value === "true";
}

/** edit description: matching rules, uniqueness, multiple changes, and what is and is not required. */
function getEditDescription(): string {
	return `Replace exact text in a file.

- old_string must match the current file exactly, including indentation; line endings are normalized, so LF text matches a CRLF file. When copying from read output, drop the line-number prefix (the number and the \`|\` after it).
- old_string must occur exactly once; include more surrounding lines to make it unique, or set replace_all to change every occurrence (for example to rename a symbol within the file).
- For several separate changes in one file, make several edit calls. Calls on the same file run in order, each against the result of the previous one, so they can go in one response.
- Reading the file first is not required, but old_string must reflect its current content; read it if you have not seen it recently.
- Trailing whitespace on new_string lines is removed, except in Markdown files.
- An empty old_string creates the file when it does not exist yet.
- Prefer editing existing files; create new files only when needed. Directories and Jupyter notebooks (.ipynb) cannot be edited.`;
}

export function createEditToolDefinition(
	cwd: string,
	options?: EditToolOptions,
): ToolDefinition<typeof editSchema, EditToolDetails | undefined, EditRenderState> {
	const ops = options?.operations ?? defaultEditOperations;
	const readState = options?.readState ?? createReadStateStore();
	return {
		name: "edit",
		label: "edit",
		description: getEditDescription(),
		promptSnippet: editToolSystemPromptContribution.snippet,
		promptGuidelines: [...editToolSystemPromptContribution.guidelines],
		parameters: editSchema,
		// `replace_all` is intentionally optional. Strict provider schemas rewrite optional
		// properties as required nullable fields, but some upstream validators still reject
		// model calls that omit the field. Keep the Claude Code-compatible edit contract
		// optional instead of surfacing that provider-side mismatch as a tool failure.
		constrainedSampling: false,
		renderShell: "self",
		prepareArguments(input) {
			if (!input || typeof input !== "object") return input as EditToolInput;
			const args = input as Record<string, unknown>;
			if (args.replace_all === "true") return { ...args, replace_all: true } as EditToolInput;
			if (args.replace_all === "false") return { ...args, replace_all: false } as EditToolInput;
			return input as EditToolInput;
		},
		async execute(_toolCallId, input: EditToolInput, signal?: AbortSignal, _onUpdate?, ctx?: ExtensionContext) {
			const filePath = input.file_path;
			const absolutePath = resolveToCwd(filePath, ctx?.cwd || cwd);
			const replaceAll = normalizeReplaceAll(input.replace_all);
			return withFileMutationQueue(absolutePath, async () => {
				if (signal?.aborted) throw new Error("Operation aborted");
				if (input.old_string === input.new_string) {
					throw new Error("No changes to make: old_string and new_string are exactly the same.");
				}
				let fileStat: Stats | undefined;
				try {
					fileStat = await fsStat(absolutePath);
				} catch (error) {
					if (!isMissingFileError(error)) throw error;
				}
				if (!fileStat) {
					if (input.old_string !== "") {
						throw new Error(`File does not exist. Note: your current working directory is ${ctx?.cwd || cwd}.`);
					}
					const newContent = input.new_string;
					const diff = generateEditDiff(filePath, "", newContent, [
						{ matchIndex: 0, matchLength: 0, newText: newContent },
					]);
					if (signal?.aborted) throw new Error("Operation aborted");
					await ops.writeFile(absolutePath, newContent, "utf8", signal);
					const statResult = await fsStat(absolutePath);
					const content = Buffer.from(input.new_string, "utf8").toString("utf8");
					readState.set(absolutePath, {
						content,
						timestamp: Math.floor(statResult.mtimeMs),
						offset: undefined,
						limit: undefined,
					});
					return successResult(filePath, diff, "", newContent);
				}
				if (fileStat.isDirectory())
					throw new Error(`Cannot edit '${filePath}': the specified path is an existing directory.`);
				if (fileStat.size > 1024 * 1024 * 1024) {
					throw new Error(
						`File is too large to edit (${fileStat.size} bytes). Maximum editable file size is 1 GB.`,
					);
				}
				if (filePath.toLowerCase().endsWith(".ipynb"))
					throw new Error("File is a Jupyter Notebook, which this tool cannot edit.");
				await ops.access(absolutePath);
				const buffer = await ops.readFile(absolutePath);
				if (signal?.aborted) throw new Error("Operation aborted");
				const metadata = decodeFileText(buffer);
				const validated = validateEditText(metadata.content, {
					filePath,
					oldString: input.old_string,
					newString: input.new_string,
					replaceAll,
				});
				const replacements = getEditReplacements(
					metadata.content,
					validated.actualOldString,
					validated.newString,
					replaceAll,
				);
				const newContent = applyTextReplacements(metadata.content, replacements);
				if (newContent === metadata.content)
					throw new Error("No changes to make: old_string and new_string are exactly the same.");
				// Compute both diff formats before writing, so a diff failure leaves the file and read state intact.
				const diff = generateEditDiff(filePath, metadata.content, newContent, replacements);
				const originalContent = metadata.raw.slice(metadata.bom.length);
				const finalContent =
					metadata.bom +
					(originalContent === metadata.content
						? newContent
						: applyReplacementsToOriginal(originalContent, replacements));
				if (signal?.aborted) throw new Error("Operation aborted");
				await ops.writeFile(absolutePath, finalContent, metadata.encoding, signal);
				const updatedStat = await fsStat(absolutePath);
				readState.set(absolutePath, {
					content: newContent,
					timestamp: Math.floor(updatedStat.mtimeMs),
					offset: undefined,
					limit: undefined,
				});
				if (signal?.aborted) throw new Error("Operation aborted");
				return successResult(filePath, diff, validated.actualOldString, validated.newString, replaceAll);
			});
		},
		...editRenderers,
	};
}

function successResult(filePath: string, diff: EditDiff, oldString: string, newString: string, replaceAll = false) {
	return {
		content: [
			{
				type: "text" as const,
				text: replaceAll
					? "All occurrences were successfully replaced."
					: `The file ${filePath} has been updated successfully.`,
			},
		],
		details: {
			...diff,
			oldString,
			newString,
		},
	};
}

export function createEditTool(cwd: string, options?: EditToolOptions): AgentTool<typeof editSchema> {
	return wrapToolDefinition(createEditToolDefinition(cwd, options));
}
