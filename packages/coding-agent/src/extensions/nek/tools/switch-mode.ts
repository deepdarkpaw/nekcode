import { openObject } from "@earendil-works/pi-ai/utils/schema-builders";
import { StringEnum } from "@earendil-works/pi-ai/utils/string-enum";
import { opt, type Static, str } from "@earendil-works/pi-schema";
import type { ExtensionContext, ToolDefinition } from "../../../core/extensions/types.ts";
import { modeLabel, switchModeResult } from "../prompts/plan-mode.ts";
import { SWITCH_MODE } from "../prompts/tool-descriptions.ts";
import { MODES, SWITCH_MODE_TOOL_NAME } from "../state/session-state.ts";
import type { Mode } from "../types.ts";
import { switchModeRenderers } from "../ui/renderers.ts";

const switchModeSchema = openObject({
	explanation: opt(
		str({
			description:
				"Optional explanation for why the mode switch is requested. This helps the user understand why you're switching modes.",
		}),
	),
	target_mode_id: StringEnum(MODES, { description: "The mode to switch to. Allowed values: 'plan', 'agent'." }),
});

/** Validated switch_mode arguments. */
export type SwitchModeToolInput = Static<typeof switchModeSchema>;

/** Access to the mode owned by the extension. */
export interface SwitchModeToolOptions {
	getMode(): Mode;
	/** Apply an approved switch. The tool result carries the enter notice, so no reminder is queued. */
	setMode(mode: Mode, ctx: ExtensionContext): void;
}

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}

/**
 * Cursor SwitchMode as `switch_mode` (description and schema from reference/cursor/cursor-tools-2026.json, agent and
 * plan only). Every switch needs the user's confirmation; without dialog UI the call fails and the mode is unchanged.
 */
export function createSwitchModeToolDefinition(
	options: SwitchModeToolOptions,
): ToolDefinition<typeof switchModeSchema, undefined> {
	return {
		name: SWITCH_MODE_TOOL_NAME,
		label: "Mode",
		promptSnippet: "Propose switching between agent and plan mode (the user approves)",
		description: SWITCH_MODE,
		parameters: switchModeSchema,
		// The confirmation is asked again after a crash; switching to the same mode twice is harmless.
		replay: "safe",
		executionMode: "sequential",
		async execute(_toolCallId, { explanation, target_mode_id }: SwitchModeToolInput, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const current = options.getMode();
			if (target_mode_id === current) return textResult(`Already in ${modeLabel(current)} mode.`);
			if (!ctx.hasUI) throw new Error("Mode switch requires user approval, which is unavailable in this run mode.");
			let approved: boolean;
			if (ctx.mode === "rpc") {
				if (!ctx.ui.structured) throw new Error("Structured UI is unavailable in RPC mode.");
				const result = await ctx.ui.structured<{ approved: boolean }>(
					"nek.switch_mode",
					{ from: current, to: target_mode_id, ...(explanation === undefined ? {} : { explanation }) },
					{ signal },
				);
				signal?.throwIfAborted();
				if (result === undefined)
					return textResult(
						`Mode switch cancelled before approval. Stay in ${modeLabel(current)} mode. No user decision was received; ask again if needed.`,
					);
				if (typeof result.approved !== "boolean") throw new Error("Invalid result for nek.switch_mode.");
				approved = result.approved;
			} else {
				approved = await ctx.ui.confirm(`Switch to ${modeLabel(target_mode_id)} mode?`, explanation ?? "", {
					signal,
				});
			}
			signal?.throwIfAborted();
			if (options.getMode() !== current)
				throw new Error("The mode changed while this approval was pending. Request a new approval.");
			if (!approved) return textResult(`User declined the mode switch. Stay in ${modeLabel(current)} mode.`);
			options.setMode(target_mode_id, ctx);
			return textResult(switchModeResult(target_mode_id));
		},
		...switchModeRenderers,
	};
}
