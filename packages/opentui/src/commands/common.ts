import { existsSync } from "node:fs";
import type { SharedCommand } from "@earendil-works/pi-coding-agent/modes/shared/commands/context";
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
