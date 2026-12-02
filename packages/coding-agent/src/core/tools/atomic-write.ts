import {
	chmodSync,
	closeSync,
	fsyncSync,
	openSync,
	readlinkSync,
	renameSync,
	type Stats,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { platform } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const WINDOWS_RENAME_RETRY_DELAY_MS = 1_000;

/** Options used by the atomic file writer. */
export interface AtomicWriteOptions {
	/** Encoding used to turn the text into bytes. */
	encoding: BufferEncoding;
	/** Aborting during the retry delay leaves the target untouched. */
	signal?: AbortSignal;
}

function isMissingFileError(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function flushFile(path: string): void {
	const descriptor = openSync(path, "r+");
	try {
		fsyncSync(descriptor);
	} finally {
		closeSync(descriptor);
	}
}

function resolveWriteTarget(filePath: string): string {
	try {
		const linkTarget = readlinkSync(filePath);
		return isAbsolute(linkTarget) ? linkTarget : resolve(dirname(filePath), linkTarget);
	} catch (error) {
		if (
			!isMissingFileError(error) &&
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			error.code !== "EINVAL"
		) {
			throw error;
		}
		return filePath;
	}
}

function statIfExists(path: string): Stats | undefined {
	try {
		return statSync(path);
	} catch (error) {
		if (!isMissingFileError(error)) throw error;
		return undefined;
	}
}

function sameTargetSnapshot(before: Stats | undefined, after: Stats | undefined): boolean {
	if (before === undefined || after === undefined) return before === after;
	return (
		before.dev === after.dev &&
		before.ino === after.ino &&
		before.size === after.size &&
		before.mtimeMs === after.mtimeMs &&
		before.ctimeMs === after.ctimeMs &&
		before.mode === after.mode
	);
}

function isWindowsRenameLockError(error: unknown): boolean {
	return (
		platform() === "win32" &&
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error.code === "EPERM" || error.code === "EBUSY")
	);
}

/** Stage and flush one replacement, then rename it atomically, with one retry for Windows file locks. */
export async function atomicWriteFileAsync(
	filePath: string,
	content: string,
	{ encoding, signal }: AtomicWriteOptions,
): Promise<void> {
	if (signal?.aborted) throw new Error("Operation aborted");
	const targetPath = resolveWriteTarget(filePath);
	const tempPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
	const targetStat = statIfExists(targetPath);

	try {
		writeFileSync(tempPath, content, { encoding, ...(targetStat ? {} : { mode: 0o666 }) });
		flushFile(tempPath);
		if (targetStat) chmodSync(tempPath, targetStat.mode);
		try {
			renameSync(tempPath, targetPath);
		} catch (error) {
			if (!isWindowsRenameLockError(error)) throw error;
			await delay(WINDOWS_RENAME_RETRY_DELAY_MS, undefined, { signal });
			if (signal?.aborted) throw new Error("Operation aborted");
			// Do not overwrite a change the process holding the file made while we waited.
			if (resolveWriteTarget(filePath) !== targetPath || !sameTargetSnapshot(targetStat, statIfExists(targetPath))) {
				throw new Error(
					"File changed while waiting to retry replacement. Read the current content before retrying.",
				);
			}
			renameSync(tempPath, targetPath);
		}
	} catch (atomicError) {
		try {
			unlinkSync(tempPath);
		} catch {
			// The temporary file may not have been created.
		}
		if (signal?.aborted) throw new Error("Operation aborted");
		throw atomicError;
	}
}
