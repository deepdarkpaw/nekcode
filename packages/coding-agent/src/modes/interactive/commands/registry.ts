/**
 * Built-in slash command table for the built-in TUI.
 *
 * Mirrors OpenTUI's `commands/registry.ts`: `/name` matches exactly and commands with
 * `acceptsArgs` also match `/name <args>`; `clearEditor` records whether the editor is cleared
 * before the handler runs or after it finishes. The handlers stay on InteractiveMode and are
 * reached through {@link InteractiveCommandHost}; moving them to shared implementations is the next
 * step of the dual-frontend plan.
 */

/** What the built-in commands call on the interactive mode. */
export interface InteractiveCommandHost {
	clearEditor(): void;
	showSettingsSelector(): void;
	showModelsSelector(): void;
	handleModelCommand(searchTerm: string | undefined): Promise<void>;
	handleThinkingCommand(searchTerm: string | undefined): void;
	handleExportCommand(text: string): Promise<void>;
	handleImportCommand(text: string): Promise<void>;
	handleShareCommand(): Promise<void>;
	handleCopyCommand(): Promise<void>;
	handleNameCommand(text: string): void;
	handleSessionCommand(): void;
	handleChangelogCommand(): void;
	handleHotkeysCommand(): void;
	showUserMessageSelector(): void;
	handleCloneCommand(): Promise<void>;
	showTreeSelector(): void;
	showTrustSelector(): void;
	handleLoginCommand(providerRef: string | undefined): Promise<void>;
	showLogoutSelector(): void;
	handleClearCommand(): Promise<void>;
	handleCompactCommand(customInstructions: string | undefined): Promise<void>;
	handleReloadCommand(): Promise<void>;
	handleDebugCommand(): void;
	handleArminSaysHi(): void;
	handleDementedDelves(): void;
	showSessionSelector(): void;
	shutdown(): Promise<void>;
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
	{ name: "settings", acceptsArgs: false, clearEditor: "after", run: (host) => host.showSettingsSelector() },
	{ name: "scoped-models", acceptsArgs: false, clearEditor: "before", run: (host) => host.showModelsSelector() },
	{ name: "model", acceptsArgs: true, clearEditor: "before", run: (host, { args }) => host.handleModelCommand(args) },
	{
		name: "thinking",
		acceptsArgs: true,
		clearEditor: "before",
		run: (host, { args }) => host.handleThinkingCommand(args),
	},
	{ name: "export", acceptsArgs: true, clearEditor: "after", run: (host, { text }) => host.handleExportCommand(text) },
	{ name: "import", acceptsArgs: true, clearEditor: "after", run: (host, { text }) => host.handleImportCommand(text) },
	{ name: "share", acceptsArgs: false, clearEditor: "after", run: (host) => host.handleShareCommand() },
	{ name: "copy", acceptsArgs: false, clearEditor: "after", run: (host) => host.handleCopyCommand() },
	{ name: "name", acceptsArgs: true, clearEditor: "after", run: (host, { text }) => host.handleNameCommand(text) },
	{ name: "session", acceptsArgs: false, clearEditor: "after", run: (host) => host.handleSessionCommand() },
	{ name: "changelog", acceptsArgs: false, clearEditor: "after", run: (host) => host.handleChangelogCommand() },
	{ name: "hotkeys", acceptsArgs: false, clearEditor: "after", run: (host) => host.handleHotkeysCommand() },
	{ name: "fork", acceptsArgs: false, clearEditor: "after", run: (host) => host.showUserMessageSelector() },
	{ name: "clone", acceptsArgs: false, clearEditor: "before", run: (host) => host.handleCloneCommand() },
	{ name: "tree", acceptsArgs: false, clearEditor: "after", run: (host) => host.showTreeSelector() },
	{ name: "trust", acceptsArgs: false, clearEditor: "after", run: (host) => host.showTrustSelector() },
	{ name: "login", acceptsArgs: true, clearEditor: "before", run: (host, { args }) => host.handleLoginCommand(args) },
	{ name: "logout", acceptsArgs: false, clearEditor: "after", run: (host) => host.showLogoutSelector() },
	{ name: "new", acceptsArgs: false, clearEditor: "before", run: (host) => host.handleClearCommand() },
	{
		name: "compact",
		acceptsArgs: true,
		clearEditor: "before",
		run: (host, { args }) => host.handleCompactCommand(args),
	},
	{ name: "reload", acceptsArgs: false, clearEditor: "before", run: (host) => host.handleReloadCommand() },
	{ name: "debug", acceptsArgs: false, clearEditor: "after", run: (host) => host.handleDebugCommand() },
	{ name: "arminsayshi", acceptsArgs: false, clearEditor: "after", run: (host) => host.handleArminSaysHi() },
	{ name: "dementedelves", acceptsArgs: false, clearEditor: "after", run: (host) => host.handleDementedDelves() },
	{ name: "resume", acceptsArgs: false, clearEditor: "after", run: (host) => host.showSessionSelector() },
	{ name: "quit", acceptsArgs: false, clearEditor: "before", run: (host) => host.shutdown() },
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
