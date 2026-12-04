import { describe, expect, test, vi } from "vitest";
import { BUILTIN_SLASH_COMMANDS } from "../src/core/slash-commands.ts";
import {
	INTERACTIVE_COMMANDS,
	type InteractiveCommandHost,
	matchInteractiveCommand,
	runInteractiveCommand,
} from "../src/modes/interactive/commands/registry.ts";

function host(calls: string[]): InteractiveCommandHost {
	return new Proxy({} as InteractiveCommandHost, {
		get: (_target, key: string) =>
			key === "handleReloadCommand"
				? async () => {
						calls.push(key);
					}
				: () => {
						calls.push(key);
					},
	});
}

/** A command that records when it runs, finishing asynchronously or not. */
function recording(calls: string[], clearEditor: "before" | "after", async: boolean) {
	return {
		command: {
			name: "recording",
			acceptsArgs: false,
			clearEditor,
			run: () => {
				calls.push(`run:${clearEditor}`);
				return async ? Promise.resolve() : undefined;
			},
		},
		invocation: { args: undefined, text: "/recording" },
	};
}

describe("built-in TUI command table", () => {
	test("covers every autocomplete command plus the hidden ones", () => {
		const names = new Set(INTERACTIVE_COMMANDS.map((command) => command.name));
		for (const command of BUILTIN_SLASH_COMMANDS) expect(names.has(command.name)).toBe(true);
		expect(names.has("debug")).toBe(true);
	});

	test("matches exact names, and arguments only for commands that accept them", () => {
		expect(matchInteractiveCommand("/model gpt")?.invocation).toEqual({ args: "gpt", text: "/model gpt" });
		expect(matchInteractiveCommand("/model")?.invocation.args).toBeUndefined();
		expect(matchInteractiveCommand("/modelx")).toBeUndefined();
		expect(matchInteractiveCommand("/settings now")).toBeUndefined();
		expect(matchInteractiveCommand("hello /model")).toBeUndefined();
	});

	test("clears the editor before or after the handler like the former inline dispatch", async () => {
		const calls: string[] = [];
		await runInteractiveCommand(host(calls), matchInteractiveCommand("/reload")!);
		await runInteractiveCommand(host(calls), recording(calls, "after", true));
		expect(calls).toEqual(["clearEditor", "handleReloadCommand", "run:after", "clearEditor"]);
	});

	test("synchronous handlers clear the editor synchronously", () => {
		const calls: string[] = [];
		void runInteractiveCommand(host(calls), recording(calls, "after", false));
		expect(calls).toEqual(["run:after", "clearEditor"]);
	});

	test("a failing asynchronous handler leaves the editor text alone", async () => {
		const clearEditor = vi.fn();
		const failing = {
			command: {
				name: "failing",
				acceptsArgs: false,
				clearEditor: "after" as const,
				run: async () => {
					throw new Error("disk full");
				},
			},
			invocation: { args: undefined, text: "/failing" },
		};
		await expect(
			runInteractiveCommand({ clearEditor } as unknown as InteractiveCommandHost, failing),
		).rejects.toThrow("disk full");
		expect(clearEditor).not.toHaveBeenCalled();
	});
});
