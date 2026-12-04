import { existsSync } from "node:fs";
import { getModelSearchText } from "@earendil-works/pi-coding-agent/modes/interactive/model-search";
import type { SharedCommand } from "@earendil-works/pi-coding-agent/modes/shared/commands/context";
import { type AutocompleteItem, fuzzyFilter } from "@earendil-works/pi-tui";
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

/** `/model` argument completions: scoped models, else every available model. */
export function modelArgumentCompletions(ctx: ModeContext, prefix: string): AutocompleteItem[] | null {
	const models =
		ctx.session.scopedModels.length > 0
			? ctx.session.scopedModels.map((entry) => entry.model)
			: [...ctx.session.modelRuntime.getAvailableSnapshot()];
	if (models.length === 0) return null;
	return fuzzyFilter(models, prefix, (model) => getModelSearchText(model)).map((model) => ({
		value: `${model.provider}/${model.id}`,
		label: model.id,
		description: model.provider,
	}));
}

/** `/thinking` argument completions: the levels the current model supports. */
export function thinkingArgumentCompletions(ctx: ModeContext, prefix: string): AutocompleteItem[] | null {
	return fuzzyFilter(ctx.session.getAvailableThinkingLevels(), prefix, (level) => level).map((level) => ({
		value: level,
		label: level,
	}));
}
