import { realpathSync } from "node:fs";
import { resolve } from "node:path";

/** One recorded read of a file. Both range fields are undefined for a whole-file read. */
export interface ReadStateRecord {
	/** File content normalized to LF; empty for shell or transcript-only evidence. */
	content: string;
	/** File mtime or successful result timestamp in milliseconds. Never checked for live write rejection. */
	timestamp: number;
	/** First line read (1-indexed), or undefined when the whole file was read. */
	offset: number | undefined;
	/** Number of lines read, or undefined when the whole file was read. */
	limit: number | undefined;
}

/**
 * Read state shared by read, write, and edit. Edit does not require a prior read; its exact old_string match
 * protects against stale content. Overwriting an existing file with write still requires a prior read. A successful
 * edit records the resulting content so a subsequent write can use that record.
 */
export interface ReadStateStore {
	get(absolutePath: string): ReadStateRecord | undefined;
	set(absolutePath: string, record: ReadStateRecord): void;
	clear(): void;
}

/** Default entry limit of a store (Claude Code READ_FILE_STATE_CACHE_SIZE). */
export const DEFAULT_READ_STATE_ENTRIES = 100;

/** Default byte limit of a store, 25MB (Claude Code DEFAULT_MAX_CACHE_SIZE_BYTES). */
export const DEFAULT_READ_STATE_BYTES = 25 * 1024 * 1024;

function isMissingPathError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error.code === "ENOENT" || error.code === "ENOTDIR")
	);
}

/**
 * Cache key of a path: resolved against the process cwd and, when the file exists, resolved through symlinks
 * so a link and its target share one record. Missing files keep the resolved path, matching the keys used by
 * the file mutation queue.
 */
export function readStateKey(absolutePath: string): string {
	const resolved = resolve(absolutePath);
	try {
		return realpathSync(resolved);
	} catch (error) {
		if (isMissingPathError(error)) return resolved;
		throw error;
	}
}

/**
 * Create a store bounded by entry count and total bytes. The oldest entry is evicted first, and the newest
 * record always survives so a fresh read is never dropped by its own insertion.
 */
export function createReadStateStore(
	maxEntries: number = DEFAULT_READ_STATE_ENTRIES,
	maxBytes: number = DEFAULT_READ_STATE_BYTES,
): ReadStateStore {
	return createBoundedStore(maxEntries, maxBytes, true);
}

/**
 * Create the host's store: it keeps the evidence of each read (key, time, range) but not the file content, which
 * the host never reads back (write only checks that a record exists). Records still weigh the bytes they read, and
 * eviction is the same as `createReadStateStore`'s, so the same reads count as evidence; a large write or edit no
 * longer keeps the file's text in memory. A store an SDK caller injects keeps the content.
 */
export function createReadEvidenceStore(
	maxEntries: number = DEFAULT_READ_STATE_ENTRIES,
	maxBytes: number = DEFAULT_READ_STATE_BYTES,
): ReadStateStore {
	return createBoundedStore(maxEntries, maxBytes, false);
}

function createBoundedStore(maxEntries: number, maxBytes: number, keepContent: boolean): ReadStateStore {
	/** `bytes` is the size of the content read, kept even when the content is not. */
	const records = new Map<string, { record: ReadStateRecord; bytes: number }>();
	let totalBytes = 0;

	const evict = (): void => {
		while ((records.size > maxEntries || totalBytes > maxBytes) && records.size > 1) {
			const oldest = records.entries().next();
			if (oldest.done) return;
			totalBytes -= oldest.value[1].bytes;
			records.delete(oldest.value[0]);
		}
	};

	return {
		get(absolutePath) {
			return records.get(readStateKey(absolutePath))?.record;
		},
		set(absolutePath, record) {
			const key = readStateKey(absolutePath);
			const previous = records.get(key);
			if (previous) {
				totalBytes -= previous.bytes;
				records.delete(key);
			}
			const bytes = Buffer.byteLength(record.content, "utf-8");
			records.set(key, {
				record: keepContent || record.content === "" ? record : { ...record, content: "" },
				bytes,
			});
			totalBytes += bytes;
			evict();
		},
		clear() {
			records.clear();
			totalBytes = 0;
		},
	};
}
