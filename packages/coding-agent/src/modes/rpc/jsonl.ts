import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/**
 * Serialize a single strict JSONL record.
 *
 * Framing is LF-only. Payload strings may contain other Unicode separators such as
 * U+2028 and U+2029. Clients must split records on `\n` only.
 */
export function serializeJsonLine(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}

/** Default longest record a JSONL reader accepts, in UTF-16 code units (about 256 MB of ASCII). */
export const DEFAULT_MAX_JSONL_LINE_LENGTH = 256 * 1024 * 1024;

export interface JsonlLineReaderOptions {
	/** Longest record accepted, in UTF-16 code units; default `DEFAULT_MAX_JSONL_LINE_LENGTH`. */
	maxLineLength?: number;
	/**
	 * A record grew past `maxLineLength`. It is dropped as it arrives (memory stays bounded) and reading resumes after
	 * its terminating LF, so later records still parse. `length` is the size seen so far.
	 */
	onOverflow?: (length: number) => void;
}

/**
 * Attach an LF-only JSONL reader to a stream.
 *
 * This intentionally does not use Node readline. Readline splits on additional
 * Unicode separators that are valid inside JSON strings and therefore does not
 * implement strict JSONL framing.
 *
 * Each chunk is scanned once: a record arriving in many chunks is not rescanned from its start.
 */
export function attachJsonlLineReader(
	stream: Readable,
	onLine: (line: string) => void,
	options: JsonlLineReaderOptions = {},
): () => void {
	const maxLineLength = options.maxLineLength ?? DEFAULT_MAX_JSONL_LINE_LENGTH;
	const decoder = new StringDecoder("utf8");
	/** Chunks of the record still open (no LF yet). */
	let pending: string[] = [];
	let pendingLength = 0;
	/** The open record overflowed: drop text up to its LF. */
	let dropping = false;

	const emitLine = (line: string) => {
		onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
	};

	const takePending = (tail: string): string => {
		const line = pending.length === 0 ? tail : pending.join("") + tail;
		pending = [];
		pendingLength = 0;
		return line;
	};

	const keep = (text: string) => {
		if (text.length === 0 || dropping) return;
		if (pendingLength + text.length > maxLineLength) {
			const length = pendingLength + text.length;
			pending = [];
			pendingLength = 0;
			dropping = true;
			options.onOverflow?.(length);
			return;
		}
		pending.push(text);
		pendingLength += text.length;
	};

	const onText = (text: string) => {
		let start = 0;
		while (true) {
			const newlineIndex = text.indexOf("\n", start);
			if (newlineIndex === -1) {
				keep(text.slice(start));
				return;
			}
			const part = text.slice(start, newlineIndex);
			start = newlineIndex + 1;
			if (dropping) {
				dropping = false;
				continue;
			}
			if (pendingLength + part.length > maxLineLength) {
				const length = pendingLength + part.length;
				pending = [];
				pendingLength = 0;
				options.onOverflow?.(length);
				continue;
			}
			emitLine(takePending(part));
		}
	};

	const onData = (chunk: string | Buffer) => {
		onText(typeof chunk === "string" ? chunk : decoder.write(chunk));
	};

	const onEnd = () => {
		onText(decoder.end());
		if (!dropping && pendingLength > 0) emitLine(takePending(""));
		pending = [];
		pendingLength = 0;
		dropping = false;
	};

	stream.on("data", onData);
	stream.on("end", onEnd);

	return () => {
		stream.off("data", onData);
		stream.off("end", onEnd);
	};
}
