/**
 * Durable host hooks that only map engine requests onto extension events: `session_before_compact`,
 * `tool_call`, and `tool_result` (plus tool-result image normalization). The hooks tied to the
 * session's run state (context, answer, turn boundaries) stay in `AgentSession`.
 */

import { type NormalizeToolResultImagesOptions, normalizeToolResultImages } from "../../utils/tool-result-images.ts";
import type { ExtensionRunner } from "../extensions/runner.ts";
import type { SessionEntry } from "../session-manager.ts";
import type { DurableHostHooks } from "./hooks.ts";

/** Session state the extension hooks read when they run. */
export interface ExtensionHostHookDeps {
	/** The current extension runner (replaced on reload). */
	extensionRunner(): ExtensionRunner;
	/** The current branch, shown to `session_before_compact`. */
	branch(): SessionEntry[];
	/** Tool-result image normalization for the current model and settings. */
	imageOptions(): NormalizeToolResultImagesOptions;
}

export function createExtensionHostHooks(
	deps: ExtensionHostHookDeps,
): Required<Pick<DurableHostHooks, "beforeCompact" | "toolCall" | "toolResult">> {
	return {
		beforeCompact: async (request) => {
			const result = await deps.extensionRunner().emit({
				type: "session_before_compact",
				preparation: request.preparation,
				branchEntries: deps.branch(),
				...(request.customInstructions === undefined ? {} : { customInstructions: request.customInstructions }),
				reason: request.reason,
				willRetry: request.reason === "overflow",
				signal: request.signal,
			});
			if (result?.cancel === true) return { cancel: true };
			return result?.compaction === undefined ? undefined : { compaction: result.compaction };
		},
		toolCall: async (event) => {
			const runner = deps.extensionRunner();
			if (!runner.hasHandlers("tool_call")) return undefined;
			return await runner.emitToolCall({ type: "tool_call", ...event });
		},
		toolResult: async (event) => {
			const runner = deps.extensionRunner();
			const hookResult = runner.hasHandlers("tool_result")
				? await runner.emitToolResult({ type: "tool_result", ...event })
				: undefined;
			const content = hookResult?.content ?? event.content;
			// Runs after the extension hook so images injected or replaced by extensions are normalized too.
			const normalizedContent = await normalizeToolResultImages(content, deps.imageOptions());
			if (hookResult === undefined && normalizedContent === content) return undefined;
			return { ...hookResult, content: normalizedContent };
		},
	};
}
