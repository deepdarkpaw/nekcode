import { existsSync } from "node:fs";
import type { SharedCommand } from "@earendil-works/pi-coding-agent/modes/shared/commands/context";
import {
	modelArgumentCompletions as sharedModelArgumentCompletions,
	thinkingArgumentCompletions as sharedThinkingArgumentCompletions,
} from "@earendil-works/pi-coding-agent/modes/shared/commands/model-commands";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { ModeContext } from "../mode/mode-context.ts";
import type { CommandDefinition } from "./registry.ts";

/** A command implemented once for both frontends (modes/shared/commands). */
export function fromShared(
	command: SharedCommand,
	extras: Pick<CommandDefinition, "getArgumentCompletions"> = {},
): CommandDefinition {
	return {
		...extras,
		name: command.name,
		acceptsArgs: command.acceptsArgs,
		clearEditor: command.clearEditor,
		...(command.hidden ? { hidden: true } : {}),
		run: (ctx, invocation) => command.run(ctx.commandContext(), invocation),
	};
}

export function reportOperationError(ctx: ModeContext, prefix: string, error: unknown): void {
	ctx.showError(`${prefix}: ${error instanceof Error ? error.message : String(error)}`);
}

export function existingPathCompletion(prefix: string): { value: string; label: string }[] | null {
	if (!prefix || !existsSync(prefix)) return null;
	return [{ value: prefix, label: prefix }];
}

/** `/model` argument completions (shared with the built-in TUI). */
export function modelArgumentCompletions(ctx: ModeContext, prefix: string): AutocompleteItem[] | null {
	return sharedModelArgumentCompletions(ctx, prefix);
}

/** `/thinking` argument completions (shared with the built-in TUI). */
export function thinkingArgumentCompletions(ctx: ModeContext, prefix: string): AutocompleteItem[] | null {
	return sharedThinkingArgumentCompletions(ctx, prefix);
}
