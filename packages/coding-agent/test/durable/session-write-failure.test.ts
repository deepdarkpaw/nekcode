import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { CommittedWriteError } from "../../src/core/durable/session-store.ts";
import { type SqliteDriver, setSqliteDriver } from "../../src/core/durable/sqlite.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { assistant } from "./session-fixtures.ts";
import { tempDir } from "./support.ts";

/** Lock releases that report a failure after really releasing, as an unlink refused after the commit would. */
const lockControl = vi.hoisted(() => ({ failReleases: 0 }));

vi.mock("../../src/core/durable/lock.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/core/durable/lock.ts")>();
	return {
		...actual,
		acquireSessionLock(path: string) {
			const lock = actual.acquireSessionLock(path);
			return {
				path: lock.path,
				release() {
					lock.release();
					if (lockControl.failReleases > 0) {
						lockControl.failReleases--;
						throw Object.assign(new Error("EBUSY: injected lock release failure"), { code: "EBUSY" });
					}
				},
			};
		},
	};
});

const nodeDriver: SqliteDriver = {
	open: (path, options) =>
		new DatabaseSync(path, { readOnly: options.readOnly ?? false, timeout: options.busyTimeoutMs }),
};
/** Writable opens to refuse next, as a full disk or a busy network drive would. */
let failingWrites = 0;
setSqliteDriver({
	open(path, options) {
		if (!options.readOnly && failingWrites > 0) {
			failingWrites--;
			throw Object.assign(new Error("ENOSPC: injected write failure"), { code: "ENOSPC" });
		}
		return nodeDriver.open(path, options);
	},
});

const cleanups: (() => void)[] = [];
afterEach(() => {
	failingWrites = 0;
	lockControl.failReleases = 0;
	for (const cleanup of cleanups.splice(0)) cleanup();
});
afterAll(() => setSqliteDriver(nodeDriver));

function sessionDir(): string {
	const made = tempDir("nek-write-failure-");
	cleanups.push(made.cleanup);
	return made.dir;
}

const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 1 });

describe("synchronous session write failures", () => {
	it("does not keep an entry in memory when appending it fails", () => {
		const session = SessionManager.create("/work/project", sessionDir());
		const firstId = session.appendMessage(user("first question"));
		const file = session.getSessionFile()!;

		failingWrites = 1;
		expect(() => session.appendMessage(assistant("lost answer"))).toThrow(/injected write failure/);
		expect(session.getLeafId()).toBe(firstId);
		expect(session.getEntryCount()).toBe(1);
		expect(session.getEntries().map((entry) => entry.id)).toEqual([firstId]);

		const secondId = session.appendMessage(assistant("second answer"));
		expect(session.getEntry(secondId)?.parentId).toBe(firstId);
		expect(
			SessionManager.open(file)
				.getBranch()
				.map((entry) => entry.id),
		).toEqual([firstId, secondId]);
	});

	it("does not keep an entry in memory when creating the session fails", () => {
		const session = SessionManager.create("/work/project", sessionDir());
		const modelChangeId = session.appendModelChange("anthropic", "claude-sonnet-4-5");
		const file = session.getSessionFile()!;

		failingWrites = 1;
		expect(() => session.appendMessage(user("first question"))).toThrow(/injected write failure/);
		expect(existsSync(file)).toBe(false);
		expect(session.getLeafId()).toBe(modelChangeId);
		expect(session.getEntries().map((entry) => entry.id)).toEqual([modelChangeId]);

		const userId = session.appendMessage(user("second question"));
		const reopened = SessionManager.open(file);
		expect(reopened.getEntries().map((entry) => entry.type)).toEqual(["model_change", "message"]);
		expect(reopened.getEntry(userId)?.parentId).toBe(modelChangeId);
	});

	it("keeps a committed entry when only releasing the lock fails afterwards", () => {
		const session = SessionManager.create("/work/project", sessionDir());
		const firstId = session.appendMessage(user("first question"));
		const file = session.getSessionFile()!;

		lockControl.failReleases = 1;
		let thrown: unknown;
		try {
			session.appendMessage(assistant("stored answer"));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(CommittedWriteError);
		const storedId = session.getLeafId()!;
		expect(storedId).not.toBe(firstId);
		expect(session.getEntry(storedId)?.parentId).toBe(firstId);

		const nextId = session.appendMessage(user("next question"));
		expect(session.getEntry(nextId)?.parentId).toBe(storedId);
		expect(
			SessionManager.open(file)
				.getBranch()
				.map((entry) => entry.id),
		).toEqual([firstId, storedId, nextId]);
	});

	it("does not write a created session twice when releasing its lock fails", () => {
		const session = SessionManager.create("/work/project", sessionDir());
		const file = session.getSessionFile()!;

		lockControl.failReleases = 1;
		expect(() => session.appendMessage(user("first question"))).toThrow(CommittedWriteError);
		const firstId = session.getLeafId()!;
		const secondId = session.appendMessage(assistant("answer"));

		const reopened = SessionManager.open(file);
		expect(reopened.getEntries().map((entry) => entry.id)).toEqual([firstId, secondId]);
	});
});
