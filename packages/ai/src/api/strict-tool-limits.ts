import {
	haveStrictToolsBeenRejected,
	markStrictToolsRejected,
	prefersStrictTools,
	strictToolRejectionReason,
} from "./strict-tool-rejections.ts";

/** @deprecated Use strictToolRejectionReason; kept for extensions compiled against the older API. */
export function isStrictToolLimitError(message: string): boolean {
	return strictToolRejectionReason(message) === "strict_tool_limits_exceeded";
}

/** @deprecated Use haveStrictToolsBeenRejected. */
export const hasExceededStrictToolLimits = haveStrictToolsBeenRejected;

/** @deprecated Use markStrictToolsRejected. */
export const markStrictToolLimitsExceeded = markStrictToolsRejected;

export { prefersStrictTools };
