#!/usr/bin/env node
import { printVersion } from "./cli/version.ts";

async function runCli(args: string[]): Promise<void> {
	// Mixed flags must go through the normal parser and diagnostic/command precedence.
	if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
		printVersion();
		return;
	}
	if (args[0] === "gui-info") {
		const { runGuiInfoCommand } = await import("./cli/gui-info.ts");
		process.exitCode = runGuiInfoCommand(args.slice(1));
		return;
	}
	const { setupCli } = await import("./cli/setup.ts");
	setupCli();
	const { main } = await import("./main.ts");
	await main(args);
}

void runCli(process.argv.slice(2));
