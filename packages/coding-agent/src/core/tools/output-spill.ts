import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatSize } from "./truncate.ts";

/** Output waiting for the disk above which the producer is asked to pause. */
export const SPILL_HIGH_WATER_BYTES = 1024 * 1024;
/** Output waiting for the disk beyond which more output is not saved (a producer that does not pause). */
export const SPILL_MAX_QUEUED_BYTES = 16 * 1024 * 1024;

/**
 * Flow control a consumer of command output offers the process that produces it. Like a stream's `write()`
 * returning false, `paused` asks the producer to stop delivering output until `onResume` calls back.
 */
export interface OutputFlowControl {
	readonly paused: boolean;
	/** Call `listener` once the consumer takes output again; at once when it is not paused. */
	onResume(listener: () => void): void;
}

/**
 * The full output of a command, written to a temporary file with bounded memory: past `SPILL_HIGH_WATER_BYTES`
 * waiting for the disk it is `paused`, and output a producer keeps sending past `SPILL_MAX_QUEUED_BYTES`, or after
 * a write error, is not saved but counted (see `incomplete`). Write errors never escape as events.
 */
export class OutputSpillFile implements OutputFlowControl {
	readonly path: string;
	readonly #stream: WriteStream;
	#error: Error | undefined;
	#droppedBytes = 0;
	#resumeListeners: Array<() => void> = [];
	#closing: Promise<void> | undefined;

	constructor(prefix: string) {
		this.path = join(tmpdir(), `${prefix}-${randomBytes(8).toString("hex")}.log`);
		this.#stream = createWriteStream(this.path);
		this.#stream.on("error", (error) => {
			this.#error ??= error;
			this.#resume();
		});
		this.#stream.on("drain", () => this.#resume());
	}

	get paused(): boolean {
		return (
			this.#error === undefined &&
			this.#closing === undefined &&
			this.#stream.writableLength >= SPILL_HIGH_WATER_BYTES
		);
	}

	onResume(listener: () => void): void {
		if (this.paused) this.#resumeListeners.push(listener);
		else listener();
	}

	write(chunk: Buffer | string): void {
		const size = typeof chunk === "string" ? Buffer.byteLength(chunk, "utf-8") : chunk.length;
		if (size === 0) return;
		if (
			this.#error !== undefined ||
			this.#closing !== undefined ||
			this.#stream.writableLength + size > SPILL_MAX_QUEUED_BYTES
		) {
			this.#droppedBytes += size;
			return;
		}
		this.#stream.write(chunk);
	}

	/** Why the file does not hold all of the output, when it does not. */
	get incomplete(): string | undefined {
		if (this.#error) return `could not be saved: ${this.#error.message}`;
		if (this.#droppedBytes > 0) return `${formatSize(this.#droppedBytes)} arrived faster than it could be saved`;
		return undefined;
	}

	/** Finish the file. Resolves once it is written or failed; never rejects (see `incomplete`). */
	close(): Promise<void> {
		this.#closing ??= new Promise<void>((resolve) => {
			if (this.#error) {
				this.#stream.destroy();
				resolve();
				return;
			}
			this.#stream.once("error", () => resolve());
			this.#stream.end(() => resolve());
		});
		this.#resume();
		return this.#closing;
	}

	#resume(): void {
		if (this.paused) return;
		const listeners = this.#resumeListeners;
		this.#resumeListeners = [];
		for (const listener of listeners) listener();
	}
}
