import {
	appendFileSync,
	closeSync,
	existsSync,
	fstatSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import type { SessionInfo, SessionInfoBuilder } from "../session-entries.ts";

/**
 * Listing cache of one durable session, next to its database `<name>.sqlite`, so that listing does not open every
 * database.
 *
 * Version 2, which this version writes, is two files:
 * - `<name>.meta2.json`, small: ids, name, times, message count, where the first user message is in the text file,
 *   how many bytes of the text file it describes (`textBytes`), and the modification time of the database it
 *   describes (`databaseModifiedMs`);
 * - `<name>.text2`: the text of the user and assistant messages joined by spaces, appended to as the session grows.
 * The writer commits to the database, then appends to the text file, then replaces the metadata. A reader trusts the
 * metadata only while the database still has the modification time it records and the text file holds at least
 * `textBytes` bytes, and otherwise rebuilds from the database; a crash between any two steps leaves metadata that no
 * longer matches the database.
 *
 * Version 1, `<name>.meta.json`, is one JSON file holding all the text, rewritten after every write; earlier versions
 * write and read it. This version still reads a fresh one, and turns it into version 2 when it may write, but never
 * writes it: an earlier version sharing the sessions directory sees its version 1 file go stale once this version
 * writes the session, and rebuilds it from the database. Neither touches the other's files.
 */
type SidecarV1 = {
	readonly version: 1;
	readonly id: string;
	readonly cwd: string;
	readonly name?: string;
	readonly parentSessionPath?: string;
	readonly created: string;
	/** Last activity, or the header time; absent when neither is known and the file time applies. */
	readonly modified?: string;
	readonly messageCount: number;
	readonly firstMessage: string;
	readonly allMessagesText: string;
};

/** Bytes of the text file holding one message. */
type TextRange = { readonly start: number; readonly length: number };

type SidecarV2 = {
	readonly version: 2;
	readonly id: string;
	readonly cwd: string;
	readonly name?: string;
	readonly parentSessionPath?: string;
	/** The raw header timestamp: listing builds `created` from it exactly as JSONL listing does. */
	readonly created: string;
	/** Last activity, or the header time; absent when neither is known and the database time applies. */
	readonly modified?: string;
	readonly messageCount: number;
	/** The first user message in the text file; absent without one. */
	readonly firstMessage?: TextRange;
	/** Bytes of the text file this metadata describes; later bytes are not part of it. */
	readonly textBytes: number;
	/** Modification time of the database (`databaseModifiedMs`) this metadata describes. */
	readonly databaseModifiedMs: number;
};

/** What a writer has put in the text file of a session. */
export interface SidecarText {
	readonly bytes: number;
	/** Texts written, as counted by `SessionInfoBuilder.textCount`. */
	readonly texts: number;
	readonly firstMessage?: TextRange;
}

const NO_FIRST_MESSAGE = "(no messages)";

function stem(databasePath: string): string {
	return databasePath.endsWith(".sqlite") ? databasePath.slice(0, -".sqlite".length) : databasePath;
}

/** The version 1 listing file of a session, which earlier versions write. */
export function sidecarPath(databasePath: string): string {
	return `${stem(databasePath)}.meta.json`;
}

function metadataPath(databasePath: string): string {
	return `${stem(databasePath)}.meta2.json`;
}

function textPath(databasePath: string): string {
	return `${stem(databasePath)}.text2`;
}

/** Every listing file a session may have: version 1, and the metadata and text of version 2. */
export function sidecarPaths(databasePath: string): string[] {
	return [sidecarPath(databasePath), metadataPath(databasePath), textPath(databasePath)];
}

function replaceFile(path: string, data: string): void {
	const temporary = `${path}.tmp-${process.pid}`;
	writeFileSync(temporary, data);
	renameSync(temporary, path);
}

/** `texts` joined onto what `from` describes, with the first user message located when it is among them. */
function joinTexts(
	builder: SessionInfoBuilder,
	texts: readonly string[],
	from: SidecarText,
): { readonly chunk: string; readonly text: SidecarText } {
	let bytes = from.bytes;
	let firstMessage = from.firstMessage;
	const parts: string[] = [];
	for (let index = 0; index < texts.length; index++) {
		const text = texts[index]!;
		if (bytes > 0) {
			parts.push(" ");
			bytes += 1;
		}
		const length = Buffer.byteLength(text);
		if (firstMessage === undefined && builder.firstMessageOrdinal === from.texts + index) {
			firstMessage = { start: bytes, length };
		}
		parts.push(text);
		bytes += length;
	}
	return {
		chunk: parts.join(""),
		text: { bytes, texts: from.texts + texts.length, ...(firstMessage === undefined ? {} : { firstMessage }) },
	};
}

/** Make the text file hold exactly `bytes` bytes when it holds at least that many (dropping an unfinished append). */
function trimText(path: string, bytes: number): boolean {
	let size: number;
	try {
		size = statSync(path).size;
	} catch {
		return false;
	}
	if (size < bytes) return false;
	if (size > bytes) truncateSync(path, bytes);
	return true;
}

/**
 * Write the listing files of the session at `databasePath` after a commit that left the database at
 * `databaseModifiedMs`: append the texts `builder` collected since `written` to the text file (or write it anew from
 * a builder that has every text), then replace the metadata. The texts are taken out of `builder` once written.
 *
 * Returns what the text file now holds; `written` unchanged when the session has no header yet or a step failed (the
 * next write tries again); `undefined` when the text file lost what `written` describes and `builder` no longer has
 * it: the metadata is removed, so readers rebuild from the database until a builder with every text writes again.
 */
export function writeSidecar(
	databasePath: string,
	builder: SessionInfoBuilder,
	written: SidecarText | undefined,
	databaseModifiedMs: number,
): SidecarText | undefined {
	const info = builder.build(databasePath, new Date(Number.NaN));
	if (info === null) return written;
	const texts = builder.allMessages;
	const textFile = textPath(databasePath);
	let next: SidecarText;
	if (
		written !== undefined &&
		written.texts + texts.length === builder.textCount &&
		trimText(textFile, written.bytes)
	) {
		const joined = joinTexts(builder, texts, written);
		if (joined.chunk.length > 0) appendFileSync(textFile, joined.chunk);
		next = joined.text;
	} else if (texts.length === builder.textCount) {
		const joined = joinTexts(builder, texts, { bytes: 0, texts: 0 });
		replaceFile(textFile, joined.chunk);
		next = joined.text;
	} else {
		rmSync(metadataPath(databasePath), { force: true });
		return undefined;
	}
	const metadata: SidecarV2 = {
		version: 2,
		id: info.id,
		cwd: info.cwd,
		...(info.name === undefined ? {} : { name: info.name }),
		...(info.parentSessionPath === undefined ? {} : { parentSessionPath: info.parentSessionPath }),
		created: String(builder.header?.timestamp),
		...(Number.isNaN(info.modified.getTime()) ? {} : { modified: info.modified.toISOString() }),
		messageCount: info.messageCount,
		...(next.firstMessage === undefined ? {} : { firstMessage: next.firstMessage }),
		textBytes: next.bytes,
		databaseModifiedMs,
	};
	replaceFile(metadataPath(databasePath), JSON.stringify(metadata));
	texts.length = 0;
	return next;
}

/**
 * Write version 2 listing files from the session info of a fresh version 1 file, which describes the database at
 * `databaseModifiedMs`. Does nothing when the first message cannot be located in the text.
 */
export function migrateSidecar(databasePath: string, info: SessionInfo, databaseModifiedMs: number): void {
	const text = info.allMessagesText;
	let firstMessage: TextRange | undefined;
	if (info.firstMessage !== NO_FIRST_MESSAGE) {
		const at = text.indexOf(info.firstMessage);
		if (at < 0) return;
		firstMessage = { start: Buffer.byteLength(text.slice(0, at)), length: Buffer.byteLength(info.firstMessage) };
	}
	const textBytes = Buffer.byteLength(text);
	replaceFile(textPath(databasePath), text);
	const metadata: SidecarV2 = {
		version: 2,
		id: info.id,
		cwd: info.cwd,
		...(info.name === undefined ? {} : { name: info.name }),
		...(info.parentSessionPath === undefined ? {} : { parentSessionPath: info.parentSessionPath }),
		created: Number.isNaN(info.created.getTime()) ? "" : info.created.toISOString(),
		...(Number.isNaN(info.modified.getTime()) || info.modified.getTime() === databaseModifiedMs
			? {}
			: { modified: info.modified.toISOString() }),
		messageCount: info.messageCount,
		...(firstMessage === undefined ? {} : { firstMessage }),
		textBytes,
		databaseModifiedMs,
	};
	replaceFile(metadataPath(databasePath), JSON.stringify(metadata));
}

/** Fresh listing files of a session and the version they came from; `undefined` when none is fresh. */
export interface FreshSidecar {
	readonly info: SessionInfo;
	readonly version: 1 | 2;
}

/**
 * The session info fresh listing files cache for the database at `databaseModifiedMs`: version 2, else version 1.
 * Without `text`, a version 2 sidecar gives an empty `allMessagesText` and reads only the first message from its text
 * file; a version 1 sidecar holds all the text in one file and always gives it.
 */
export function readFreshSidecar(
	databasePath: string,
	databaseModifiedMs: number,
	text = true,
): FreshSidecar | undefined {
	const current = readSidecarV2(databasePath, databaseModifiedMs, text);
	if (current !== undefined) return { info: current, version: 2 };
	const legacy = readSidecarV1(databasePath, databaseModifiedMs);
	return legacy === undefined ? undefined : { info: legacy, version: 1 };
}

function isRange(value: unknown): value is TextRange {
	if (typeof value !== "object" || value === null) return false;
	const range = value as Record<string, unknown>;
	return Number.isSafeInteger(range.start) && Number.isSafeInteger(range.length);
}

function readSidecarV2(databasePath: string, databaseModifiedMs: number, text: boolean): SessionInfo | undefined {
	let metadata: SidecarV2;
	try {
		metadata = JSON.parse(readFileSync(metadataPath(databasePath), "utf8")) as SidecarV2;
	} catch {
		return undefined;
	}
	if (
		metadata?.version !== 2 ||
		metadata.databaseModifiedMs !== databaseModifiedMs ||
		!Number.isSafeInteger(metadata.textBytes) ||
		typeof metadata.id !== "string" ||
		typeof metadata.cwd !== "string" ||
		typeof metadata.messageCount !== "number" ||
		(metadata.firstMessage !== undefined &&
			(!isRange(metadata.firstMessage) ||
				metadata.firstMessage.start + metadata.firstMessage.length > metadata.textBytes))
	) {
		return undefined;
	}
	let fd: number;
	try {
		fd = openSync(textPath(databasePath), "r");
	} catch {
		return undefined;
	}
	let firstMessage = NO_FIRST_MESSAGE;
	let allMessagesText = "";
	try {
		if (fstatSync(fd).size < metadata.textBytes) return undefined;
		const read = (start: number, length: number): string => {
			const buffer = Buffer.alloc(length);
			let done = 0;
			while (done < length) {
				const count = readSync(fd, buffer, done, length - done, start + done);
				if (count === 0) break;
				done += count;
			}
			return buffer.toString("utf8", 0, done);
		};
		if (text) {
			const bytes = Buffer.alloc(metadata.textBytes);
			let done = 0;
			while (done < bytes.length) {
				const count = readSync(fd, bytes, done, bytes.length - done, done);
				if (count === 0) return undefined;
				done += count;
			}
			allMessagesText = bytes.toString("utf8");
			if (metadata.firstMessage !== undefined) {
				const { start, length } = metadata.firstMessage;
				firstMessage = bytes.toString("utf8", start, start + length);
			}
		} else if (metadata.firstMessage !== undefined) {
			firstMessage = read(metadata.firstMessage.start, metadata.firstMessage.length);
		}
	} catch {
		return undefined;
	} finally {
		closeSync(fd);
	}
	return {
		path: databasePath,
		id: metadata.id,
		cwd: metadata.cwd,
		name: metadata.name,
		parentSessionPath: metadata.parentSessionPath,
		created: new Date(metadata.created),
		modified: metadata.modified === undefined ? new Date(databaseModifiedMs) : new Date(metadata.modified),
		messageCount: metadata.messageCount,
		firstMessage,
		allMessagesText,
	};
}

/** The session info a fresh version 1 file caches: one at least as new as the database. */
export function readSidecarV1(databasePath: string, databaseModifiedMs: number): SessionInfo | undefined {
	const path = sidecarPath(databasePath);
	try {
		if (!existsSync(path) || statSync(path).mtimeMs < databaseModifiedMs) return undefined;
		const sidecar = JSON.parse(readFileSync(path, "utf8")) as SidecarV1;
		if (sidecar.version !== 1) return undefined;
		return {
			path: databasePath,
			id: sidecar.id,
			cwd: sidecar.cwd,
			name: sidecar.name,
			parentSessionPath: sidecar.parentSessionPath,
			created: new Date(sidecar.created),
			modified: sidecar.modified === undefined ? new Date(databaseModifiedMs) : new Date(sidecar.modified),
			messageCount: sidecar.messageCount,
			firstMessage: sidecar.firstMessage,
			allMessagesText: sidecar.allMessagesText,
		};
	} catch {
		return undefined;
	}
}
