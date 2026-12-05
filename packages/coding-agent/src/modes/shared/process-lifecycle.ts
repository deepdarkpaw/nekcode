/**
 * Process lifecycle of a terminal frontend: graceful shutdown (interactive quit and signals), the
 * fatal-error exit, crashes and dead terminals, and the signal handlers that lead to them. Both
 * frontends use one {@link ProcessLifecycle}; what stopping the screen means is theirs, through
 * {@link ProcessLifecycleHost}.
 */

import * as fs from "node:fs";
import { APP_NAME } from "../../config.ts";
import type { AgentSession } from "../../core/agent-session.ts";
import type { SessionManager } from "../../core/session-manager.ts";
import { errorMessage } from "../../utils/errors.ts";
import { stopThemeWatcher, theme } from "../interactive/theme/theme.ts";
import {
	crashExtensionHint,
	crashReportInstructions,
	exitForDeadTerminal,
	exitForUncaughtException,
	recordCrashSafely,
	registerProcessLifecycleHandlers,
} from "./lifecycle.ts";

function quoteIfNeeded(value: string): string {
	if (value.length > 0 && !/[^a-zA-Z0-9_\-./~:@]/.test(value)) {
		return value;
	}
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The command that resumes this session, for a persisted session on a terminal; otherwise undefined. */
export function formatResumeCommand(sessionManager: SessionManager): string | undefined {
	if (!process.stdout.isTTY) return undefined;
	if (!sessionManager.isPersisted()) return undefined;

	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile || !fs.existsSync(sessionFile)) return undefined;

	const args = [APP_NAME];
	if (!sessionManager.usesDefaultSessionDir()) {
		args.push("--session-dir", quoteIfNeeded(sessionManager.getSessionDir()));
	}
	args.push("--session", sessionManager.getSessionId());
	return args.join(" ");
}

export interface ProcessLifecycleHost {
	/** Dispose the runtime; extensions receive `session_shutdown`. */
	disposeRuntime(): Promise<void>;
	session(): AgentSession;
	disableThemeSync(): void;
	/** Drain in-flight key release events so they do not leak to the parent shell over slow SSH. */
	drainInput(): Promise<void>;
	/** Stop the frontend and restore the terminal. */
	stop(): void;
	/** Stop after a fatal error, leaving the transcript (with the error) on the normal screen. */
	stopAfterFatalError(): void;
	/** Restore the terminal before the process dies on an uncaught exception. */
	restoreTerminalOnCrash(): void;
	/** Runs after an interactive quit disposed the runtime, before the resume hint. */
	afterInteractiveDispose?(): void;
	/** The dimmed "To resume this session:" label of the resume hint. */
	dimResumeLabel(text: string): string;
	showError(message: string): void;
	/** A themed line below a fatal error (extension hint, crash report instructions). */
	addFatalNote(text: string): void;
}

export class ProcessLifecycle {
	/** Set once shutdown starts (or the process is dying); a second shutdown is a no-op. */
	shuttingDown = false;
	/** An extension asked to shut down while the agent was busy; honoured when it settles. */
	shutdownRequested = false;
	private cleanups: Array<() => void> = [];
	private readonly host: ProcessLifecycleHost;

	constructor(host: ProcessLifecycleHost) {
		this.host = host;
	}

	register(): void {
		this.unregister();
		this.cleanups.push(
			registerProcessLifecycleHandlers({
				onSignal: () => void this.shutdown({ fromSignal: true }),
				onDeadTerminal: () => this.emergencyTerminalExit(),
				onUncaughtException: (error) => this.uncaughtCrash(error),
			}),
		);
	}

	unregister(): void {
		for (const cleanup of this.cleanups) cleanup();
		this.cleanups = [];
	}

	/**
	 * Shut down and exit. Signal handlers stay registered until terminal cleanup completes:
	 * `signal-exit` re-sends SIGTERM/SIGHUP when only its own listeners remain.
	 *
	 * On a signal, extensions are disposed before the terminal is touched, so their teardown runs
	 * even if restoring a dead terminal fails. An interactive quit (Ctrl+D, Ctrl+C, /quit,
	 * extension shutdown) stops the screen first, so extension UI cleanup cannot repaint the
	 * final frame, and prints how to resume the session.
	 */
	async shutdown(options?: { fromSignal?: boolean }): Promise<void> {
		if (this.shuttingDown) return;
		this.shuttingDown = true;
		const host = this.host;

		if (options?.fromSignal) {
			await host.disposeRuntime();
			host.disableThemeSync();
			await host.drainInput();
			host.stop();
			process.exit(0);
		}

		host.disableThemeSync();
		await host.drainInput();
		host.stop();
		await host.disposeRuntime();
		host.afterInteractiveDispose?.();

		const resumeCommand = formatResumeCommand(host.session().sessionManager);
		if (resumeCommand) {
			process.stdout.write(`${host.dimResumeLabel("To resume this session:")} ${resumeCommand}\n`);
		}
		process.exit(0);
	}

	/** Shut down if an extension asked to while the agent was busy. */
	async checkShutdownRequested(): Promise<void> {
		if (this.shutdownRequested) await this.shutdown();
	}

	/** Show the error with an extension hint and crash report instructions, then exit with status 1. */
	async handleFatalRuntimeError(prefix: string, error: unknown): Promise<never> {
		this.host.showError(`${prefix}: ${errorMessage(error)}`);
		const extensionHint = this.extensionHint(error);
		if (extensionHint) this.host.addFatalNote(theme.fg("warning", extensionHint));
		if (this.recordCrash("fatal_error", error)) {
			this.host.addFatalNote(theme.fg("muted", crashReportInstructions(this.host.session().sessionFile)));
		}
		stopThemeWatcher();
		this.host.stopAfterFatalError();
		process.exit(1);
	}

	private extensionHint(error: unknown): string | undefined {
		return crashExtensionHint(error, () => this.host.session().resourceLoader.getExtensions().extensions);
	}

	private recordCrash(kind: "uncaught_exception" | "fatal_error", error: unknown): boolean {
		return recordCrashSafely(kind, error, () => ({
			sessionFile: this.host.session().sessionFile,
			cwd: this.host.session().sessionManager.getCwd(),
		}));
	}

	private emergencyTerminalExit(): never {
		this.shuttingDown = true;
		return exitForDeadTerminal(() => this.unregister());
	}

	/**
	 * Last resort for uncaught exceptions: the terminal is still alive, so restore cooked mode, the
	 * cursor and the keyboard protocols before exiting instead of leaving a raw terminal behind.
	 */
	private uncaughtCrash(error: Error): never {
		if (this.shuttingDown) process.exit(1);
		this.shuttingDown = true;
		return exitForUncaughtException(error, {
			unregister: () => this.unregister(),
			restoreTerminal: () => this.host.restoreTerminalOnCrash(),
			extensionHint: (cause) => this.extensionHint(cause),
			recordCrash: (cause) => this.recordCrash("uncaught_exception", cause),
			crashReportInstructions: () => crashReportInstructions(this.host.session().sessionFile),
		});
	}
}
