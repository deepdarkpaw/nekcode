/**
 * Version 2 listing sidecars: small metadata plus an append-only text file, kept consistent across crashes, and
 * shared with earlier versions that read and write version 1 (`<name>.meta.json`) in the same sessions directory.
 */

import {
	appendFileSync,
	existsSync,
	readFileSync,
	rmSync,
	statSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { readSidecarV1, sidecarPath } from "../../src/core/durable/session-sidecar.ts";
import { readSnapshotHeader } from "../../src/core/durable/session-snapshot.ts";
import { databaseModifiedMs } from "../../src/core/durable/session-store.ts";
import type { SessionInfo } from "../../src/core/session-entries.ts";
import { readAnySessionHeader } from "../../src/core/session-listing.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { assistant } from "./session-fixtures.ts";
import { tempDir } from "./support.ts";

const CWD = "/work/project";
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function dir(): string {
	const made = tempDir("nek-sidecar-");
	cleanups.push(made.cleanup);
	return made.dir;
}

const metadataOf = (database: string) => database.replace(/\.sqlite$/u, ".meta2.json");
const textOf = (database: string) => database.replace(/\.sqlite$/u, ".text2");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

/** A session of `turns` user/assistant pairs, written one message per write. */
function session(directory: string, turns: string[]): { manager: SessionManager; database: string } {
	const manager = SessionManager.create(CWD, directory);
	for (const turn of turns) {
		manager.appendMessage({ role: "user", content: turn, timestamp: Date.now() });
		manager.appendMessage(assistant(`reply to ${turn}`));
	}
	return { manager, database: manager.getSessionFile()! };
}

/** The session info rebuilt from the database alone. */
async function rebuilt(directory: string): Promise<SessionInfo[]> {
	const saved = new Map<string, Buffer>();
	for (const info of await SessionManager.list(CWD, directory)) {
		for (const path of [metadataOf(info.path), textOf(info.path), sidecarPath(info.path)]) {
			if (existsSync(path)) saved.set(path, readFileSync(path));
			rmSync(path, { force: true });
		}
	}
	try {
		const sessions = await SessionManager.list(CWD, directory);
		// Listing wrote the sidecars again; put the ones under test back.
		for (const info of sessions) {
			for (const path of [metadataOf(info.path), textOf(info.path), sidecarPath(info.path)])
				rmSync(path, { force: true });
		}
		return sessions;
	} finally {
		for (const [path, content] of saved) writeFileSync(path, content);
	}
}

/** A version 1 sidecar as an earlier version writes it after a write: the whole info, newer than the database. */
function writeVersion1(info: SessionInfo, overrides: Partial<Record<string, unknown>> = {}): void {
	const path = sidecarPath(info.path);
	writeFileSync(
		path,
		JSON.stringify({
			version: 1,
			id: info.id,
			cwd: info.cwd,
			...(info.name === undefined ? {} : { name: info.name }),
			created: info.created.toISOString(),
			modified: info.modified.toISOString(),
			messageCount: info.messageCount,
			firstMessage: info.firstMessage,
			allMessagesText: info.allMessagesText,
			...overrides,
		}),
	);
	const later = new Date(databaseModifiedMs(info.path) + 1000);
	utimesSync(path, later, later);
}

describe("version 2 sidecar", () => {
	it("appends each write's text and rewrites only the small metadata", () => {
		const directory = dir();
		const { manager, database } = session(directory, ["first question"]);
		const texts = ["first question", "reply to first question"];
		expect(readFileSync(textOf(database), "utf8")).toBe(texts.join(" "));
		for (const turn of ["second", "third"]) {
			const before = readFileSync(textOf(database), "utf8");
			manager.appendMessage({ role: "user", content: turn, timestamp: Date.now() });
			texts.push(turn);
			const after = readFileSync(textOf(database), "utf8");
			expect(after).toBe(`${before} ${turn}`);
			manager.appendSessionInfo(`named ${turn}`);
		}
		const metadata = readJson(metadataOf(database));
		expect(metadata).toMatchObject({
			version: 2,
			messageCount: 4,
			name: "named third",
			textBytes: statSync(textOf(database)).size,
			databaseModifiedMs: databaseModifiedMs(database),
			firstMessage: { start: 0, length: "first question".length },
		});
		expect(JSON.stringify(metadata)).not.toContain("reply to");
		// Earlier versions' sidecar is neither written nor needed.
		expect(existsSync(sidecarPath(database))).toBe(false);
	});

	it("lists the same sessions as the database describes, with and without text", async () => {
		const directory = dir();
		const { manager } = session(directory, ["héllo wörld 👋", "second"]);
		manager.appendSessionInfo("named");
		session(directory, ["another"]);
		const assistantFirst = SessionManager.create(CWD, directory);
		assistantFirst.appendMessage(assistant("assistant speaks first"));

		const expected = await rebuilt(directory);
		const full = await SessionManager.list(CWD, directory);
		expect(full).toEqual(expected);
		const metadata = await SessionManager.listMetadata(CWD, directory);
		expect(metadata).toEqual(expected.map((info) => ({ ...info, allMessagesText: "" })));
		expect(full.find((info) => info.name === "named")?.firstMessage).toBe("héllo wörld 👋");
		expect(full.find((info) => info.allMessagesText === "assistant speaks first")?.firstMessage).toBe(
			"(no messages)",
		);
		for (const info of full) {
			const { id, cwd, timestamp } = readSnapshotHeader(info.path)!;
			expect(readAnySessionHeader(info.path)).toEqual({ type: "session", id, cwd, timestamp });
		}
	});

	describe("after a crash between two steps of a write", () => {
		/** Sidecar files of a two-message session, and the session after a third message. */
		async function crashed(keep: "neither" | "text"): Promise<{ database: string; manager: SessionManager }> {
			const directory = dir();
			const { manager, database } = session(directory, ["one"]);
			const saved = { metadata: readFileSync(metadataOf(database)), text: readFileSync(textOf(database)) };
			manager.appendMessage({ role: "user", content: "two", timestamp: Date.now() });
			// The commit happened; the sidecar steps did not (or only the text did).
			writeFileSync(metadataOf(database), saved.metadata);
			if (keep === "neither") writeFileSync(textOf(database), saved.text);
			return { database, manager };
		}

		it("rebuilds when only the database was written", async () => {
			const { database } = await crashed("neither");
			const directory = database.slice(0, Math.max(database.lastIndexOf("\\"), database.lastIndexOf("/")));
			const [info] = await SessionManager.list(CWD, directory);
			expect(info?.messageCount).toBe(3);
			expect(info?.allMessagesText).toBe("one reply to one two");
		});

		it("rebuilds when the text was appended but not the metadata", async () => {
			const { database } = await crashed("text");
			const directory = database.slice(0, Math.max(database.lastIndexOf("\\"), database.lastIndexOf("/")));
			expect((await SessionManager.listMetadata(CWD, directory))[0]?.messageCount).toBe(3);
			expect((await SessionManager.list(CWD, directory))[0]?.allMessagesText).toBe("one reply to one two");
		});

		it("rebuilds when the metadata was being replaced", async () => {
			const { database } = await crashed("text");
			writeFileSync(`${metadataOf(database)}.tmp-999999`, "{ unfinished");
			const directory = database.slice(0, Math.max(database.lastIndexOf("\\"), database.lastIndexOf("/")));
			expect((await SessionManager.list(CWD, directory))[0]?.messageCount).toBe(3);
		});

		it("does not trust a text file shorter than the metadata says", async () => {
			const directory = dir();
			const { database } = session(directory, ["one", "two"]);
			truncateSync(textOf(database), 5);
			expect((await SessionManager.listMetadata(CWD, directory))[0]?.messageCount).toBe(4);
			expect((await SessionManager.list(CWD, directory))[0]?.allMessagesText).toBe(
				"one reply to one two reply to two",
			);
		});

		it("reads only what the metadata describes, and the writer drops an unfinished append", async () => {
			const directory = dir();
			const { manager, database } = session(directory, ["one"]);
			appendFileSync(textOf(database), " half an appe");
			expect((await SessionManager.list(CWD, directory))[0]?.allMessagesText).toBe("one reply to one");
			manager.appendMessage({ role: "user", content: "two", timestamp: Date.now() });
			expect(readFileSync(textOf(database), "utf8")).toBe("one reply to one two");
		});

		it("the writer writes the sidecar anew when its text file lost what it wrote", async () => {
			const { database } = await crashed("neither");
			const reopened = SessionManager.open(database);
			reopened.appendMessage(assistant("reply to two"));
			expect(readFileSync(textOf(database), "utf8")).toBe("one reply to one two reply to two");
			expect(readJson(metadataOf(database))).toMatchObject({
				messageCount: 4,
				databaseModifiedMs: databaseModifiedMs(database),
			});
		});
	});

	describe("sharing a sessions directory with an earlier version", () => {
		it("reads a fresh version 1 sidecar and moves it to version 2", async () => {
			const directory = dir();
			const { database } = session(directory, ["one"]);
			const [info] = await rebuilt(directory);
			rmSync(metadataOf(database));
			rmSync(textOf(database));
			// The earlier version wrote the session last; its sidecar is what listing finds.
			writeVersion1(info!, { messageCount: 7 });

			const metadata = await SessionManager.listMetadata(CWD, directory);
			expect(metadata[0]?.messageCount).toBe(7);
			expect(readJson(metadataOf(database))).toMatchObject({ messageCount: 7 });
			expect(readFileSync(textOf(database), "utf8")).toBe("one reply to one");
			const full = await SessionManager.list(CWD, directory);
			expect(full[0]).toEqual({ ...info, messageCount: 7 });
			// The earlier version's file is left as it was.
			expect(readSidecarV1(database, databaseModifiedMs(database))?.messageCount).toBe(7);
		});

		it("leaves an earlier version's sidecar to go stale once this version writes", async () => {
			const directory = dir();
			const { manager, database } = session(directory, ["one"]);
			const [info] = await rebuilt(directory);
			writeVersion1(info!);
			const written = readFileSync(sidecarPath(database));
			// Its own mtime check is what the earlier version relies on.
			await new Promise((resolve) => setTimeout(resolve, 1100));
			manager.appendMessage({ role: "user", content: "two", timestamp: Date.now() });

			expect(readFileSync(sidecarPath(database))).toEqual(written);
			expect(readSidecarV1(database, databaseModifiedMs(database))).toBeUndefined();
			expect((await SessionManager.list(CWD, directory))[0]?.messageCount).toBe(3);
		});

		it("uses an earlier version's fresh sidecar over its own stale one", async () => {
			const directory = dir();
			const { manager, database } = session(directory, ["one"]);
			const stale = { metadata: readFileSync(metadataOf(database)), text: readFileSync(textOf(database)) };
			// The earlier version appends and writes its own sidecar; it does not know version 2.
			manager.appendMessage({ role: "user", content: "two", timestamp: Date.now() });
			writeFileSync(metadataOf(database), stale.metadata);
			writeFileSync(textOf(database), stale.text);
			const [current] = await rebuilt(directory);
			writeVersion1(current!);

			const listed = await SessionManager.list(CWD, directory);
			expect(listed[0]).toEqual(current);
			expect(readJson(metadataOf(database))).toMatchObject({
				messageCount: 3,
				databaseModifiedMs: databaseModifiedMs(database),
			});
		});
	});
});
