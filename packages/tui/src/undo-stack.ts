/** Most undo steps kept: far more than an editing session reaches, but a bound on memory. */
export const UNDO_STACK_LIMIT = 1000;

/**
 * Generic undo stack with clone-on-push semantics.
 *
 * Stores deep clones of state snapshots. Popped snapshots are returned
 * directly (no re-cloning) since they are already detached. Pushing past the
 * limit drops the oldest snapshot to keep editor memory bounded.
 */
export class UndoStack<S> {
	private stack: S[] = [];

	/** Push a deep clone of the given state, dropping the oldest snapshot when full. */
	push(state: S): void {
		if (this.stack.length >= UNDO_STACK_LIMIT) this.stack.shift();
		this.stack.push(structuredClone(state));
	}

	/** Pop and return the most recent snapshot, or undefined if empty. */
	pop(): S | undefined {
		return this.stack.pop();
	}

	/** Remove all snapshots. */
	clear(): void {
		this.stack.length = 0;
	}

	get length(): number {
		return this.stack.length;
	}
}
