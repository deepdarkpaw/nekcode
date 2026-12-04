import { describe, expect, it, vi } from "vitest";
import { SessionImportFileNotFoundError } from "../src/core/agent-session-runtime.ts";
import { matchInteractiveCommand } from "../src/modes/interactive/commands/registry.ts";
import type { CommandContext } from "../src/modes/shared/commands/context.ts";
import { firstPathArgument, importCommand } from "../src/modes/shared/commands/transfer-commands.ts";

/** The path argument the built-in TUI extracts from a submitted `/import` or `/export` line. */
function pathArgument(text: string, command: "/export" | "/import"): string | undefined {
	const match = matchInteractiveCommand(text);
	return match?.command.name === command.slice(1) ? firstPathArgument(match.invocation.args) : undefined;
}

function importContext(importFromJsonl: (path: string, cwd?: string) => Promise<{ cancelled: boolean }>) {
	return {
		clearStatusIndicator: vi.fn(),
		runtimeHost: { importFromJsonl },
		showError: vi.fn(),
		showStatus: vi.fn(),
		confirm: vi.fn(async () => true),
		handleFatalRuntimeError: vi.fn(async () => {
			throw new Error("unexpected fatal error");
		}),
	};
}

async function runImport(context: ReturnType<typeof importContext>, text: string): Promise<void> {
	const match = matchInteractiveCommand(text);
	expect(match?.command.name).toBe("import");
	await importCommand.run(context as unknown as CommandContext, match!.invocation);
}

describe("/import parsing (shared by both frontends)", () => {
	it("strips quotes from /import path arguments", () => {
		expect(pathArgument('/import "path/to/session.jsonl"', "/import")).toBe("path/to/session.jsonl");
		expect(pathArgument('/import "path with spaces/session.jsonl"', "/import")).toBe(
			"path with spaces/session.jsonl",
		);
	});

	it("preserves apostrophes in unquoted /import path arguments", () => {
		expect(pathArgument("/import john's/session.jsonl", "/import")).toBe("john's/session.jsonl");
	});

	it("enforces command token boundaries", () => {
		expect(pathArgument("/important /tmp/session.jsonl", "/import")).toBe(undefined);
		expect(pathArgument("/exporter out.html", "/export")).toBe(undefined);
		expect(pathArgument("/import /tmp/session.jsonl", "/import")).toBe("/tmp/session.jsonl");
	});

	it("passes unquoted path to runtimeHost.importFromJsonl", async () => {
		const importFromJsonl = vi.fn(async () => ({ cancelled: false }));
		const context = importContext(importFromJsonl);

		await runImport(context, '/import "path/to/session.jsonl"');

		expect(context.confirm).toHaveBeenCalledWith(
			"Import session",
			"Replace current session with path/to/session.jsonl?",
		);
		expect(importFromJsonl).toHaveBeenCalledWith("path/to/session.jsonl");
		expect(context.showError).not.toHaveBeenCalled();
		expect(context.showStatus).toHaveBeenCalledWith("Session imported from: path/to/session.jsonl");
	});

	it("passes unquoted apostrophe path to runtimeHost.importFromJsonl unchanged", async () => {
		const importFromJsonl = vi.fn(async () => ({ cancelled: false }));
		const context = importContext(importFromJsonl);

		await runImport(context, "/import john's/session.jsonl");

		expect(importFromJsonl).toHaveBeenCalledWith("john's/session.jsonl");
		expect(context.showError).not.toHaveBeenCalled();
		expect(context.showStatus).toHaveBeenCalledWith("Session imported from: john's/session.jsonl");
	});

	it("shows a non-fatal error when /import path does not exist", async () => {
		const importFromJsonl = vi.fn(async (): Promise<{ cancelled: boolean }> => {
			throw new SessionImportFileNotFoundError("/tmp/missing-session.jsonl");
		});
		const context = importContext(importFromJsonl);

		await runImport(context, "/import /tmp/missing-session.jsonl");

		expect(context.showError).toHaveBeenCalledWith(
			"Failed to import session: File not found: /tmp/missing-session.jsonl",
		);
		expect(context.handleFatalRuntimeError).not.toHaveBeenCalled();
		expect(context.showStatus).not.toHaveBeenCalled();
	});
});
