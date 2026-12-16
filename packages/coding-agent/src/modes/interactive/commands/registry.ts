/**
 * Built-in slash command table for the built-in TUI.
 *
 * Mirrors OpenTUI's `commands/registry.ts`: `/name` matches exactly and commands with
 * `acceptsArgs` also match `/name <args>`; `clearEditor` records whether the editor is cleared
 * before the handler runs or after it finishes. The handlers stay on InteractiveMode and are
 * reached through {@link InteractiveCommandHost}; moving them to shared implementations is the next
 * step of the dual-frontend plan.
 */

import type { AutocompleteItem, SlashCommand } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../core/agent-session.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../../core/slash-commands.ts";
import { loginArgumentCompletions, loginCommand, logoutCommand } from "../../shared/commands/auth-commands.ts";
import { cloneCommand, createForkCommand } from "../../shared/commands/branch-commands.ts";
import type { CommandContext, SharedCommand } from "../../shared/commands/context.ts";
import {
	arminsayshiCommand,
	changelogCommand,
	dementedelvesCommand,
	hotkeysCommand,
	nameCommand,
	sessionCommand,
} from "../../shared/commands/info.ts";
import {
	fastArgumentCompletions,
	fastCommand,
	modelArgumentCompletions,
	modelCommand,
	scopedModelsCommand,
	thinkingArgumentCompletions,
	thinkingCommand,
	trustCommand,
} from "../../shared/commands/model-commands.ts";
import { resumeCommand, treeCommand } from "../../shared/commands/navigation-commands.ts";
import {
	compactCommand,
	copyCommand,
	debugCommand,
	newCommand,
	quitCommand,
} from "../../shared/commands/session-commands.ts";
import { settingsCommand } from "../../shared/commands/settings-command.ts";
import { exportCommand, importCommand, shareCommand } from "../../shared/commands/transfer-commands.ts";

/** What the built-in commands call on the interactive mode. */
export interface InteractiveCommandHost {
	clearEditor(): void;
	/** Context for the commands shared with OpenTUI. */
	commandContext(): CommandContext;
	handleReloadCommand(): Promise<void>;
}

/** Wraps a command shared with OpenTUI. */
function fromShared(command: SharedCommand): InteractiveCommand {
	return {
		name: command.name,
		acceptsArgs: command.acceptsArgs,
		clearEditor: command.clearEditor,
		run: (host, invocation) => command.run(host.commandContext(), invocation),
	};
}

/** A parsed command line. */
export interface InteractiveCommandInvocation {
	/** Trimmed text after `/name `, or undefined when there is none. */
	readonly args: string | undefined;
	/** The full trimmed submitted text. */
	readonly text: string;
}

export interface InteractiveCommand {
	/** Name without the slash. */
	readonly name: string;
	/** Also match `/name <args>`. */
	readonly acceptsArgs: boolean;
	/** Clear the editor before the handler runs, or after it finishes. */
	readonly clearEditor: "before" | "after";
	run(host: InteractiveCommandHost, invocation: InteractiveCommandInvocation): void | Promise<void>;
}

/** Built-in commands in dispatch order. */
export const INTERACTIVE_COMMANDS: readonly InteractiveCommand[] = [
	fromShared(settingsCommand),
	fromShared(scopedModelsCommand),
	fromShared(modelCommand),
	fromShared(thinkingCommand),
	fromShared(fastCommand),
	fromShared(exportCommand),
	fromShared(importCommand),
	fromShared(shareCommand),
	fromShared(copyCommand),
	fromShared(nameCommand),
	fromShared(sessionCommand),
	fromShared(changelogCommand),
	fromShared(hotkeysCommand),
	fromShared(createForkCommand("after")),
	fromShared(cloneCommand),
	fromShared(treeCommand),
	fromShared(trustCommand),
	fromShared(loginCommand),
	fromShared(logoutCommand),
	fromShared(newCommand),
	fromShared(compactCommand),
	{ name: "reload", acceptsArgs: false, clearEditor: "before", run: (host) => host.handleReloadCommand() },
	fromShared(debugCommand),
	fromShared(arminsayshiCommand),
	fromShared(dementedelvesCommand),
	fromShared(resumeCommand),
	fromShared(quitCommand),
];

export interface InteractiveCommandMatch {
	readonly command: InteractiveCommand;
	readonly invocation: InteractiveCommandInvocation;
}

/** Matches trimmed submitted text against the built-in commands. */
export function matchInteractiveCommand(text: string): InteractiveCommandMatch | undefined {
	if (!text.startsWith("/")) return undefined;
	for (const command of INTERACTIVE_COMMANDS) {
		const exact = `/${command.name}`;
		if (text === exact) return { command, invocation: { args: undefined, text } };
		if (command.acceptsArgs && text.startsWith(`${exact} `)) {
			return { command, invocation: { args: text.slice(exact.length + 1).trim(), text } };
		}
	}
	return undefined;
}

/**
 * Runs a matched command, clearing the editor at the command's point. Synchronous handlers finish
 * (and clear the editor) synchronously, exactly like the former inline dispatch.
 */
export function runInteractiveCommand(host: InteractiveCommandHost, match: InteractiveCommandMatch): Promise<void> {
	const { command, invocation } = match;
	if (command.clearEditor === "before") host.clearEditor();
	const result = command.run(host, invocation);
	if (!(result instanceof Promise)) {
		if (command.clearEditor === "after") host.clearEditor();
		return Promise.resolve();
	}
	return result.then(() => {
		if (command.clearEditor === "after") host.clearEditor();
	});
}

/** The built-in slash commands and their argument completions. */
export function builtinSlashCommandCompletions(session: AgentSession): SlashCommand[] {
	const completions: Record<string, (prefix: string) => AutocompleteItem[] | null> = {
		model: (prefix) => modelArgumentCompletions({ session }, prefix),
		thinking: (prefix) => thinkingArgumentCompletions({ session }, prefix),
		fast: fastArgumentCompletions,
		login: (prefix) => loginArgumentCompletions({ session }, prefix),
	};
	return BUILTIN_SLASH_COMMANDS.map((command) => {
		const complete = completions[command.name];
		return {
			name: command.name,
			description: command.description,
			...(command.argumentHint && { argumentHint: command.argumentHint }),
			...(complete && { getArgumentCompletions: complete }),
		};
	});
}
