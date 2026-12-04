/**
 * Process lifecycle shared by the built-in TUI and OpenTUI: signal and dead-terminal handling,
 * uncaught-exception crash reporting, and Ctrl+Z suspend. Each frontend keeps its own graceful
 * `shutdown()` sequence because the terminal teardown differs; everything else lives here.
 */

import { APP_NAME } from "../../config.ts";
import { findExtensionStackMatches, recordCrash } from "../../core/crash-log.ts";
import { killTrackedDetachedChildren } from "../../utils/shell.ts";

type ExtensionStackMetadata = Parameters<typeof findExtensionStackMatches>[1][number];

const DEAD_TERMINAL_ERROR_CODES = new Set(["EIO", "EPIPE", "ENOTCONN"]);

/** True for write errors that mean the controlling terminal is gone. */
export function isDeadTerminalError(error: unknown): boolean {
	if (!error || typeof error !== "object" || !("code" in error)) return false;
	const code = (error as NodeJS.ErrnoException).code;
	return code !== undefined && DEAD_TERMINAL_ERROR_CODES.has(code);
}

/** Hint naming loaded extensions that appear in a crash stack, or undefined when none match. */
export function formatCrashExtensionHint(extensionMatches: readonly string[] | undefined): string | undefined {
	const matches = Array.isArray(extensionMatches)
		? extensionMatches.filter((match): match is string => typeof match === "string" && match.length > 0)
		: [];
	if (matches.length === 0) return undefined;
	const quoted = matches.map((match) => `\`${match}\``);
	const labels =
		quoted.length === 1
			? quoted[0]
			: quoted.length === 2
				? quoted.join(" and ")
				: `${quoted.slice(0, -1).join(", ")}, and ${quoted[quoted.length - 1]}`;
	const noun = matches.length === 1 ? "extension" : "extensions";
	const pronoun = matches.length === 1 ? "it" : "them";
	return `A stack frame came from loaded ${noun} ${labels}, which may be involved. Run \`${APP_NAME}\` without the matching \`-e\` ${pronoun === "it" ? "option" : "options"} to confirm.`;
}

/** Extension hint for an error; never throws. */
export function crashExtensionHint(
	error: unknown,
	extensions: () => readonly ExtensionStackMetadata[],
): string | undefined {
	try {
		return formatCrashExtensionHint(
			findExtensionStackMatches(error instanceof Error ? error.stack : undefined, extensions()),
		);
	} catch {
		return undefined;
	}
}

/** Persists a crash for inspection on the next start. Returns false when nothing was written. */
export function recordCrashSafely(
	kind: "uncaught_exception" | "fatal_error",
	error: unknown,
	session: () => { sessionFile: string | undefined; cwd: string },
): boolean {
	try {
		const { sessionFile, cwd } = session();
		return recordCrash({ kind, error, sessionFile, cwd }) !== undefined;
	} catch {
		return false;
	}
}

/** Follow-up line printed after a recorded crash. */
export function crashReportInstructions(sessionFile: string | undefined): string {
	const resume = sessionFile ? `run \`${APP_NAME} -r\` to resume the session.` : "restart nek.";
	return `A crash occurred: ${resume}`;
}

/** Callbacks for {@link registerProcessLifecycleHandlers}. */
export interface ProcessLifecycleHandlers {
	/** SIGTERM (and SIGHUP outside Windows): start the graceful signal shutdown. */
	onSignal(): void;
	/** stdout/stderr reported EIO/EPIPE/ENOTCONN. */
	onDeadTerminal(): void;
	/** Last-resort uncaught exception handler. */
	onUncaughtException(error: Error): void;
}

/**
 * Registers signal, dead-terminal and uncaught-exception handlers. Signal listeners are prepended
 * and stay registered until the returned cleanup runs, so `signal-exit` does not re-send the
 * signal while terminal cleanup is still in progress (#5724).
 */
export function registerProcessLifecycleHandlers(handlers: ProcessLifecycleHandlers): () => void {
	const cleanups: Array<() => void> = [];
	const signals: NodeJS.Signals[] = ["SIGTERM"];
	if (process.platform !== "win32") signals.push("SIGHUP");
	for (const signal of signals) {
		const handler = () => {
			// SIGHUP no longer hard-exits: graceful shutdown emits session_shutdown first, then attempts
			// terminal restore. A dead terminal surfaces as EIO on those writes (#4144, #5080).
			killTrackedDetachedChildren();
			handlers.onSignal();
		};
		process.prependListener(signal, handler);
		cleanups.push(() => process.off(signal, handler));
	}
	const terminalErrorHandler = (error: Error) => {
		if (isDeadTerminalError(error)) handlers.onDeadTerminal();
		throw error;
	};
	process.stdout.on("error", terminalErrorHandler);
	process.stderr.on("error", terminalErrorHandler);
	cleanups.push(() => process.stdout.off("error", terminalErrorHandler));
	cleanups.push(() => process.stderr.off("error", terminalErrorHandler));
	// Restore the terminal before the process dies on any uncaught throw (raw mode, hidden cursor).
	const uncaughtExceptionHandler = (error: Error) => handlers.onUncaughtException(error);
	process.prependListener("uncaughtException", uncaughtExceptionHandler);
	cleanups.push(() => process.off("uncaughtException", uncaughtExceptionHandler));
	return () => {
		for (const cleanup of cleanups) cleanup();
	};
}

/** The terminal is gone: skip normal shutdown (its restore writes would re-trigger EIO). */
export function exitForDeadTerminal(unregister: () => void): never {
	unregister();
	killTrackedDetachedChildren();
	process.exit(129);
}

/** What {@link exitForUncaughtException} needs from the frontend. */
export interface UncaughtCrashHost {
	unregister(): void;
	/** Restores cooked mode, the cursor and terminal protocols. */
	restoreTerminal(): void;
	extensionHint(error: unknown): string | undefined;
	recordCrash(error: unknown): boolean;
	crashReportInstructions(): string;
}

/** Restores the terminal, prints the error with hints, records the crash and exits with 1. */
export function exitForUncaughtException(error: Error, host: UncaughtCrashHost): never {
	try {
		host.unregister();
	} catch {}
	try {
		killTrackedDetachedChildren();
	} catch {}
	try {
		host.restoreTerminal();
	} catch {}
	console.error(`${APP_NAME} exiting due to uncaughtException:`);
	console.error(error);
	const extensionHint = host.extensionHint(error);
	if (extensionHint) console.error(`\n${extensionHint}`);
	if (host.recordCrash(error)) console.error(`\n${host.crashReportInstructions()}`);
	process.exit(1);
}

/** Terminal hooks for {@link suspendToBackground}. */
export interface SuspendHost {
	/** Shown instead of suspending on Windows. */
	showStatus(message: string): void;
	/** Restores the terminal to normal mode before SIGTSTP. */
	suspend(): void;
	/** Takes the terminal back after SIGCONT. */
	resume(): void;
	/** Called when sending SIGTSTP failed after `suspend()`. */
	recoverFromFailedSuspend?(): void;
}

/**
 * Ctrl+Z: stop the UI and send SIGTSTP to the process group. The event loop is kept alive and
 * SIGINT ignored until SIGCONT, so the backgrounded process survives `fg`.
 */
export function suspendToBackground(host: SuspendHost): void {
	if (process.platform === "win32") {
		host.showStatus("Suspend to background is not supported on Windows");
		return;
	}
	// Without a ref'ed handle Node can exit on fg before the SIGCONT handler restores the terminal.
	const suspendKeepAlive = setInterval(() => {}, 2 ** 30);
	const ignoreSigint = () => {};
	process.on("SIGINT", ignoreSigint);
	process.once("SIGCONT", () => {
		clearInterval(suspendKeepAlive);
		process.removeListener("SIGINT", ignoreSigint);
		host.resume();
	});
	try {
		host.suspend();
		// pid 0 signals every process in the group.
		process.kill(0, "SIGTSTP");
	} catch (error) {
		clearInterval(suspendKeepAlive);
		process.removeListener("SIGINT", ignoreSigint);
		host.recoverFromFailedSuspend?.();
		throw error;
	}
}
