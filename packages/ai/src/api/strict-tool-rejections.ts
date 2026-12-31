import { registerSessionResourceCleanup } from "../session-resources.ts";
import type { Tool } from "../types.ts";

/** Why Claude refused a request's strict tools. */
export type StrictToolRejectionReason =
	| "strict_tool_limits_exceeded"
	| "strict_tool_schema_unsupported"
	| "schema_enforcement_failed";

const STRICT_TOOL_LIMIT_MESSAGES = [
	"The compiled grammar is too large",
	"Too many strict tools (",
	"Schemas contains too many parameters with union types (",
];
const STRICT_TOOL_SCHEMA_MESSAGE = "is not supported, because it is not a JSON Schema keyword";
const SCHEMA_ENFORCEMENT_MESSAGE = "schema_enforcement_failed";
const MAX_SESSIONS = 10_000;
const rejectedSessions = new Set<string>();

/** Only preferred strict sampling can be renegotiated; required constraints must never be weakened. */
export function prefersStrictTools(tool: Tool | undefined): boolean {
	return (
		!!tool?.constrainedSampling &&
		tool.constrainedSampling.type === "json_schema" &&
		tool.constrainedSampling.strict === "prefer"
	);
}

/** Classify the provider's strict-tool rejection without treating arbitrary 400s as negotiable. */
export function strictToolRejectionReason(message: string): StrictToolRejectionReason | undefined {
	if (STRICT_TOOL_LIMIT_MESSAGES.some((text) => message.includes(text))) return "strict_tool_limits_exceeded";
	if (message.includes(STRICT_TOOL_SCHEMA_MESSAGE)) return "strict_tool_schema_unsupported";
	if (message.includes(SCHEMA_ENFORCEMENT_MESSAGE)) return "schema_enforcement_failed";
	return undefined;
}

export function haveStrictToolsBeenRejected(sessionId: string | undefined): boolean {
	return sessionId !== undefined && rejectedSessions.has(sessionId);
}

/** Remember the negotiated mode until session cleanup, with a hard cap for unmanaged SDK callers. */
export function markStrictToolsRejected(sessionId: string | undefined): void {
	if (sessionId === undefined) return;
	rejectedSessions.add(sessionId);
	if (rejectedSessions.size > MAX_SESSIONS) {
		const oldest = rejectedSessions.values().next().value;
		if (oldest !== undefined) rejectedSessions.delete(oldest);
	}
}

registerSessionResourceCleanup((sessionId) => {
	if (sessionId === undefined) rejectedSessions.clear();
	else rejectedSessions.delete(sessionId);
});
