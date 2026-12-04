/**
 * Pure read-only projections over a session used by `AgentSession`: /session statistics, context
 * usage, fork candidates, and the last assistant text. Each takes the data it reads; none touches
 * the session's runtime state.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, contentText } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateProjectedContextTokens } from "./compaction/index.ts";
import type { ContextUsage } from "./extensions/index.ts";
import { getLatestCompactionEntry, type ReadonlySessionManager, type SessionEntry } from "./session-manager.ts";
import { addUsageToTotals, createUsageTotals } from "./usage-totals.ts";

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

/** Message counts and billed usage over ALL entries, including history compacted away. */
export function aggregateSessionStats(
	entries: readonly SessionEntry[],
): Omit<SessionStats, "sessionFile" | "sessionId" | "contextUsage"> {
	let userMessages = 0;
	let assistantMessages = 0;
	let toolResults = 0;
	let totalMessages = 0;
	let toolCalls = 0;
	const usageTotals = createUsageTotals();

	for (const entry of entries) {
		if (entry.type === "usage") {
			addUsageToTotals(usageTotals, entry.usage);
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
			addUsageToTotals(usageTotals, entry.usage);
		}
		if (entry.type !== "message") continue;
		totalMessages++;
		const message = entry.message;
		if (message.role === "user") {
			userMessages++;
		} else if (message.role === "toolResult") {
			toolResults++;
			if (message.usage) {
				addUsageToTotals(usageTotals, message.usage);
			}
		} else if (message.role === "assistant") {
			assistantMessages++;
			const assistantMsg = message as AssistantMessage;
			if (Array.isArray(assistantMsg.content)) {
				toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
			}
			addUsageToTotals(usageTotals, assistantMsg.usage);
		}
	}

	return {
		userMessages,
		assistantMessages,
		toolCalls,
		toolResults,
		totalMessages,
		tokens: {
			input: usageTotals.input,
			output: usageTotals.output,
			cacheRead: usageTotals.cacheRead,
			cacheWrite: usageTotals.cacheWrite,
			total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
		},
		cost: usageTotals.cost,
	};
}

/**
 * Context usage of the current branch. After compaction, the last assistant usage reflects the
 * pre-compaction context size, so usage is unknown until an assistant responds after the latest
 * compaction.
 */
export function computeContextUsage(
	sessionManager: Pick<ReadonlySessionManager, "buildSessionProjection" | "getBranch">,
	contextWindow: number,
): ContextUsage {
	const projection = sessionManager.buildSessionProjection();
	const branch = sessionManager.getBranch();
	const latestCompaction = getLatestCompactionEntry(branch);

	if (latestCompaction) {
		const projectedAssistants = new Set(
			projection.entries.flatMap((entry) =>
				entry.messages.some(
					(message) =>
						message.role === "assistant" &&
						message.stopReason !== "aborted" &&
						message.stopReason !== "error" &&
						calculateContextTokens(message.usage) > 0,
				)
					? [entry.sourceEntry.id]
					: [],
			),
		);
		const compactionIndex = branch.findIndex((entry) => entry.id === latestCompaction.id);
		const hasPostCompactionUsage = branch
			.slice(compactionIndex + 1)
			.some((entry) => projectedAssistants.has(entry.id));
		if (!hasPostCompactionUsage) return { tokens: null, contextWindow, percent: null };
	}

	const estimate = estimateProjectedContextTokens(projection, branch);
	const percent = (estimate.tokens / contextWindow) * 100;

	return {
		tokens: estimate.tokens,
		contextWindow,
		percent,
	};
}

/** User messages offered by the fork selector. */
export function userMessagesForForking(entries: readonly SessionEntry[]): Array<{ entryId: string; text: string }> {
	const result: Array<{ entryId: string; text: string }> = [];
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		if (entry.message.role !== "user") continue;
		const text = contentText(entry.message.content, "");
		if (text) {
			result.push({ entryId: entry.id, text });
		}
	}
	return result;
}

/** Text of the last assistant message, skipping aborted empty ones (for /copy). */
export function lastAssistantText(messages: readonly AgentMessage[]): string | undefined {
	const lastAssistant = messages
		.slice()
		.reverse()
		.find((m) => {
			if (m.role !== "assistant") return false;
			const msg = m as AssistantMessage;
			// Skip aborted messages with no content
			if (msg.stopReason === "aborted" && msg.content.length === 0) return false;
			return true;
		});

	if (!lastAssistant) return undefined;

	let text = "";
	for (const content of (lastAssistant as AssistantMessage).content) {
		if (content.type === "text") {
			text += content.text;
		}
	}

	return text.trim() || undefined;
}
