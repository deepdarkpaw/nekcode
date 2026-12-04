/**
 * Adapter between extension boundary results (`turn_end`, `agent_before_settle`) and the durable
 * engine: applying boundary drafts to a session manager, translating them into durable entry
 * drafts, and previewing the context a boundary would leave. Used by `AgentSession`.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { CompactionEntry, type ContextEdit, type EntryDraft, type EntryId } from "@earendil-works/pi-durable";
import { estimateProjectedContextTokens } from "../compaction/index.ts";
import type { BoundaryContextPreview, SessionBoundaryDraft } from "../extensions/index.ts";
import { convertToLlm } from "../messages.ts";
import {
	type ContextEditEntry,
	type SessionEntry,
	SessionManager,
	type SessionProjection,
} from "../session-manager.ts";
import { agentMessageEntry } from "./entries.ts";
import { toStrictJson } from "./json.ts";
import { plannedContextEdit } from "./session-format.ts";

/** Appends boundary drafts to `manager` as session entries. */
export function applyBoundaryDrafts(manager: SessionManager, drafts: readonly SessionBoundaryDraft[]): void {
	for (const draft of drafts) {
		switch (draft.type) {
			case "custom":
				manager.appendCustomEntry(draft.customType, draft.data);
				break;
			case "custom_message":
				manager.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
				break;
			case "context_edit":
				manager.appendContextEdit(draft.targetId, draft.replacement);
				break;
			case "compaction": {
				const projection = manager.buildSessionProjection();
				const tokensBefore = estimateProjectedContextTokens(projection, manager.getBranch()).tokens;
				manager.appendCompaction(
					draft.summary,
					draft.firstKeptEntryId,
					tokensBefore,
					draft.details,
					true,
					draft.usage,
				);
				break;
			}
		}
	}
}

/** Session entry of a committed answer: the newest assistant message entry with its timestamp. */
export function findAnswerEntryId(branch: readonly SessionEntry[], message: AssistantMessage): string | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		if (entry.message.timestamp === message.timestamp) return entry.id;
	}
	return undefined;
}

/** What a boundary context preview reads from the session. */
export interface BoundaryPreviewInputs {
	readonly sessionManager: SessionManager;
	readonly cwd: string;
	/** The session's current messages, used when there is no header to project from. */
	readonly messages: AgentMessage[];
	/** User input waiting for the next turn (durable inbox during a run, held input while settling). */
	readonly queuedInputs: AgentMessage[];
	/** Custom messages queued on the agent. */
	readonly queuedCustom: AgentMessage[];
	/** Custom messages the host holds for the next run. */
	readonly pendingCustom: AgentMessage[];
	readonly drafts: readonly SessionBoundaryDraft[];
	readonly boundary: "turn_end" | "agent_before_settle";
}

/** The context a boundary would leave after its drafts, and whether the run can continue from it. */
export function previewBoundaryContext(inputs: BoundaryPreviewInputs): BoundaryContextPreview {
	const { sessionManager, queuedInputs, queuedCustom, pendingCustom, drafts, boundary } = inputs;
	const pendingMessages: AgentMessage[] = [...queuedInputs, ...queuedCustom, ...pendingCustom];
	const hasQueued = queuedInputs.length > 0 || queuedCustom.length > 0;
	const header = sessionManager.getHeader();
	let contextEntries: BoundaryContextPreview["contextEntries"] = [];
	let contextMessages: AgentMessage[] = inputs.messages;
	if (header !== undefined && header !== null) {
		// Without drafts the preview is the current branch itself: no temporary manager is needed.
		let projection: SessionProjection;
		if (drafts.length === 0) projection = sessionManager.buildSessionProjection();
		else {
			const preview = SessionManager.inMemory(inputs.cwd, undefined, [header, ...sessionManager.getBranch()]);
			applyBoundaryDrafts(preview, drafts);
			projection = preview.buildSessionProjection();
		}
		contextEntries = projection.entries;
		contextMessages = projection.messages;
	}
	const llmMessages = convertToLlm(contextMessages);
	const finalRole = llmMessages.at(-1)?.role;
	const hasNonSystemContext = llmMessages.some((message) => message.role !== "system");
	const contextCanContinue = hasNonSystemContext && finalRole !== "assistant";
	return {
		contextEntries,
		contextMessages,
		llmMessages,
		pendingMessages,
		canContinue:
			contextCanContinue ||
			pendingCustom.length > 0 ||
			(boundary === "turn_end" ? hasQueued : finalRole === "assistant" && hasQueued),
	};
}

/** Durable entry drafts for boundary drafts, resolved against the current branch of `manager`. */
export function durableBoundaryEntries(drafts: readonly SessionBoundaryDraft[], manager: SessionManager): EntryDraft[] {
	return drafts.flatMap((draft): EntryDraft[] => {
		if (draft.type === "custom") {
			return [
				{
					kind: "nek.custom",
					data: { customType: draft.customType, data: toStrictJson(draft.data) },
				},
			];
		}
		if (draft.type === "custom_message") {
			const message: AgentMessage = {
				role: "custom",
				customType: draft.customType,
				content: draft.content,
				display: draft.display,
				details: draft.details,
				timestamp: Date.now(),
			};
			return [agentMessageEntry(message, convertToLlm)];
		}
		if (draft.type === "context_edit") {
			const edit = durableContextEdit(draft.targetId, draft.replacement, manager);
			return [
				{
					kind: "nek.context_edit",
					data: { targetId: draft.targetId, replacement: toStrictJson(draft.replacement) },
					...(edit === undefined ? {} : { edits: [edit] }),
				},
			];
		}
		const summaryMessage = {
			role: "user" as const,
			content: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${draft.summary}\n</summary>`,
			timestamp: Date.now(),
		};
		// As a pi compaction: the path from the first kept entry on, minus its system messages; nothing when that entry
		// is not on the path.
		const path = manager.getBranch();
		const firstKept = draft.firstKeptEntryId === null ? -1 : path.findIndex((e) => e.id === draft.firstKeptEntryId);
		const head = firstKept < 0 ? undefined : manager.durableIdOf(path[firstKept]!.id);
		const edits: ContextEdit[] = (head === undefined ? [] : path.slice(firstKept)).flatMap((entry) => {
			if (entry.type !== "message" || entry.message.role !== "system") return [];
			const target = manager.durableIdOf(entry.id);
			return target === undefined ? [] : [{ target: target as EntryId, action: "omit" as const }];
		});
		return [
			{
				kind: CompactionEntry.kind,
				model: convertToLlm([summaryMessage]),
				data: {
					reason: "manual",
					...(draft.details === undefined ? {} : { details: toStrictJson(draft.details) }),
				},
				head: head === undefined ? "self" : (head as EntryId),
				...(edits.length === 0 ? {} : { edits }),
			},
		];
	});
}

/** The durable edit of a boundary context edit, its target resolved to its durable entry; none when unknown. */
export function durableContextEdit(
	targetId: string,
	replacement: ContextEditEntry["replacement"],
	manager: SessionManager,
): ContextEdit | undefined {
	const entry: ContextEditEntry = {
		type: "context_edit",
		id: "",
		parentId: null,
		timestamp: new Date().toISOString(),
		targetId,
		replacement,
	};
	const edit = plannedContextEdit(entry, manager, convertToLlm);
	const target = manager.durableIdOf(targetId);
	if (edit === undefined || target === undefined) return undefined;
	return edit.action === "omit"
		? { target: target as EntryId, action: "omit" }
		: { target: target as EntryId, action: "replace", messages: edit.messages };
}
