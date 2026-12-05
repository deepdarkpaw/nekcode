/**
 * Bounded concurrency for RPC requests. Every JSONL line used to start its handler at once, so a client sending
 * requests faster than nek answers them (history pages, snapshots, entries) kept that many handlers and responses
 * in flight together. A request that waits for a slot holds only its parsed command.
 */

/** Requests that run at once; later ones wait for a slot in arrival order. */
export const MAX_RUNNING_RPC_REQUESTS = 16;

/** Requests that may wait for a slot; one more is refused at once with an error the client can retry. */
export const MAX_WAITING_RPC_REQUESTS = 1024;

/** Error text of a refused request. */
export const RPC_REQUESTS_BUSY_MESSAGE = `nek is busy: ${MAX_WAITING_RPC_REQUESTS} requests are already waiting. Retry when some finish.`;

/** Runs request handlers at most `maxRunning` at a time. */
export interface RpcRequestScheduler {
	/**
	 * Run `handle` once a slot is free, in arrival order. A `control` request (one that stops or answers work in
	 * progress, such as `abort`) runs at once and takes no slot: it must not wait behind the requests it is meant
	 * to stop. Returns false, without running `handle`, when too many requests already wait.
	 */
	submit(handle: () => Promise<void>, control?: boolean): boolean;
}

export function createRpcRequestScheduler(
	maxRunning = MAX_RUNNING_RPC_REQUESTS,
	maxWaiting = MAX_WAITING_RPC_REQUESTS,
): RpcRequestScheduler {
	let running = 0;
	const waiting: Array<() => Promise<void>> = [];
	const release = (): void => {
		running--;
		const next = waiting.shift();
		if (next) start(next);
	};
	const start = (handle: () => Promise<void>): void => {
		running++;
		void (async () => {
			try {
				await handle();
			} finally {
				release();
			}
		})();
	};
	return {
		submit(handle, control = false) {
			if (control) {
				void handle();
				return true;
			}
			if (running < maxRunning) {
				start(handle);
				return true;
			}
			if (waiting.length >= maxWaiting) return false;
			waiting.push(handle);
			return true;
		},
	};
}
