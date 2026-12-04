/**
 * Editor key actions owned by commands: model and thinking cycling, and the session shortcuts that
 * open command selectors. The mode checks these (`findKeyAction` in `registry.ts`) when the prompt
 * editor has focus, like `defaultEditor.onAction(...)` in the interactive mode. Keys come from the
 * configurable keybindings; never match literal keys here.
 */

import { showForkSelector } from "@earendil-works/pi-coding-agent/modes/shared/commands/branch-commands";
import { showModelSelector } from "@earendil-works/pi-coding-agent/modes/shared/commands/model-commands";
import { newCommand } from "@earendil-works/pi-coding-agent/modes/shared/commands/session-commands";
import { copyToClipboard } from "@earendil-works/pi-coding-agent/utils/clipboard";
import type { ModeContext } from "../mode/mode-context.ts";
import type { CommandDefinition, CommandInvocation, KeyActionDefinition } from "./registry.ts";
import { resumeCommand } from "./resume.ts";
import { treeCommand } from "./tree.ts";

/** The copy key: the last assistant message, confirmed with a flash (as the built-in TUI's key action). */
async function copyLastAssistantMessage(ctx: ModeContext): Promise<void> {
	const text = ctx.session.getLastAssistantText();
	if (!text) {
		ctx.showError("No agent messages to copy yet.");
		return;
	}
	try {
		await copyToClipboard(text);
		ctx.flash("Copied!");
	} catch (error) {
		ctx.showError(error instanceof Error ? error.message : String(error));
	}
}

function invocationOf(command: CommandDefinition): CommandInvocation {
	return { name: command.name, args: undefined, text: `/${command.name}` };
}

function runCommand(command: CommandDefinition): KeyActionDefinition["run"] {
	return (ctx) => command.run(ctx, invocationOf(command));
}

async function cycleModel(
	ctx: Parameters<KeyActionDefinition["run"]>[0],
	direction: "forward" | "backward",
): Promise<void> {
	const result = await ctx.session.cycleModel(direction);
	if (!result) {
		ctx.showStatus(ctx.session.scopedModels.length > 0 ? "Only one model in scope" : "Only one model available");
		return;
	}
	ctx.refreshChrome();
	const thinking =
		result.model.reasoning && result.thinkingLevel !== "off" ? ` (thinking: ${result.thinkingLevel})` : "";
	ctx.showStatus(`Switched to ${result.model.name || result.model.id}${thinking}`);
	void ctx.maybeWarnAboutAnthropicSubscriptionAuth(result.model);
}

export const BUILTIN_KEY_ACTIONS: readonly KeyActionDefinition[] = [
	{
		id: "app.thinking.cycle",
		run: (ctx) => {
			const level = ctx.session.cycleThinkingLevel();
			if (level === undefined) ctx.showStatus("Current model does not support thinking");
			else {
				ctx.refreshChrome();
				ctx.showStatus(`Thinking level: ${level}`);
			}
		},
	},
	{ id: "app.model.cycleForward", run: (ctx) => cycleModel(ctx, "forward") },
	{ id: "app.model.cycleBackward", run: (ctx) => cycleModel(ctx, "backward") },
	{ id: "app.model.select", run: (ctx) => showModelSelector(ctx.commandContext()) },
	{ id: "app.message.copy", run: copyLastAssistantMessage },
	{ id: "app.session.new", run: (ctx) => newCommand.run(ctx.commandContext(), { args: undefined, text: "/new" }) },
	{ id: "app.session.tree", run: runCommand(treeCommand) },
	{ id: "app.session.fork", run: (ctx) => showForkSelector(ctx.commandContext()) },
	{ id: "app.session.resume", run: runCommand(resumeCommand) },
];
