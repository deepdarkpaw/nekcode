/**
 * LIFO stack of temporary Escape handlers shared by the built-in TUI and OpenTUI.
 *
 * Long-running operations (auto-retry backoff, compaction, branch summarization, login) push a
 * handler while they run and release it when they finish. Escape runs the newest handler; when the
 * stack is empty the frontend runs its main Escape logic (abort streaming/bash, double-escape).
 *
 * Releasing is idempotent and removes exactly the pushed entry, so interleaved operations (for
 * example a retry that starts while compaction is active) can finish in any order without leaving
 * a stale handler behind or dropping the main one.
 */

/** A temporary Escape handler. */
export type EscapeHandler = () => void;

/** Removes the pushed handler. Safe to call more than once. */
export type ReleaseEscapeHandler = () => void;

export class EscapeHandlerStack {
	private readonly entries: Array<{ handler: EscapeHandler }> = [];

	/** Pushes a handler and returns its release function. */
	push(handler: EscapeHandler): ReleaseEscapeHandler {
		const entry = { handler };
		this.entries.push(entry);
		return () => {
			const index = this.entries.lastIndexOf(entry);
			if (index !== -1) this.entries.splice(index, 1);
		};
	}

	/** Runs the newest handler. Returns false when the stack is empty. */
	dispatch(): boolean {
		const entry = this.entries[this.entries.length - 1];
		if (!entry) return false;
		entry.handler();
		return true;
	}

	/** Number of active handlers. */
	get size(): number {
		return this.entries.length;
	}
}
