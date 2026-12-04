import type { SessionEntry } from "../../../core/session-manager.ts";
import type { SubagentRecord } from "../types.ts";

/** Only persisted runtime records identify a child; model-written tool arguments are not authoritative. */
function readRecord(value: unknown, id: string): SubagentRecord | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Partial<SubagentRecord>;
	if (
		record.id !== id ||
		typeof record.type !== "string" ||
		typeof record.description !== "string" ||
		typeof record.background !== "boolean" ||
		typeof record.startedAt !== "number" ||
		!Number.isFinite(record.startedAt) ||
		!["running", "completed", "errored", "aborted"].includes(record.status ?? "")
	) {
		return undefined;
	}
	return record as SubagentRecord;
}

const CHILD_TOOLS = ["subagent", "await", "stop_subagent"];

/**
 * The child snapshots one persisted entry carries, unvalidated: the details of `subagent`, `await`, and
 * `stop_subagent` results and of `nek.subagent_notice` messages, whether stored as a message or projected from the
 * durable log as a top-level `custom_message`. These details are written by the runtime; tool arguments, written by
 * the model, never count.
 */
export function subagentFacts(entry: SessionEntry): object[] {
	let details: unknown;
	if (entry.type === "message") {
		const message = entry.message;
		if (message.role === "toolResult") {
			if (!CHILD_TOOLS.includes(message.toolName)) return [];
		} else if (message.role !== "custom" || message.customType !== "nek.subagent_notice") {
			return [];
		}
		details = message.details;
	} else if (entry.type === "custom_message" && entry.customType === "nek.subagent_notice") {
		details = entry.details;
	} else {
		return [];
	}
	if (typeof details !== "object" || details === null) return [];
	const { subagent, subagents, running } = details as { subagent?: unknown; subagents?: unknown; running?: unknown };
	return [subagent, ...(Array.isArray(subagents) ? subagents : []), ...(Array.isArray(running) ? running : [])].filter(
		(fact): fact is object => typeof fact === "object" && fact !== null,
	);
}

/** Latest saved child snapshot on this branch, including await/stop results and completion notices. */
export function findBranchSubagentRecord(entries: readonly SessionEntry[], id: string): SubagentRecord | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		for (const fact of subagentFacts(entries[index]!)) {
			const record = readRecord(fact, id);
			if (record) return record;
		}
	}
	return undefined;
}
