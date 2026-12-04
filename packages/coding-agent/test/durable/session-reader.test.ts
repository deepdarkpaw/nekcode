import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { AgentSession } from "../../src/core/agent-session.ts";
import { type SqliteDriver, setSqliteDriver } from "../../src/core/durable/sqlite.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness } from "../suite/harness.ts";
import { assistant } from "./session-fixtures.ts";
import { tempDir } from "./support.ts";

const nodeDriver: SqliteDriver = {
	open: (path, options) =>
		new DatabaseSync(path, { readOnly: options.readOnly ?? false, timeout: options.busyTimeoutMs }),
};
/** Read-only connections opened and closed through the session code. */
const reads = { opened: 0, closed: 0 };
setSqliteDriver({
	open(path, options) {
		const db = nodeDriver.open(path, options);
		if (!options.readOnly) return db;
		reads.opened++;
		return {
			exec: (sql) => db.exec(sql),
			prepare: (sql) => db.prepare(sql),
			close: () => {
				reads.closed++;
				db.close();
			},
		};
	},
});
afterAll(() => setSqliteDriver(nodeDriver));

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function persisted(): SessionManager {
	const made = tempDir("nek-session-reader-");
	cleanups.push(made.cleanup);
	const session = SessionManager.create("/work/project", made.dir);
	session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	session.appendMessage(assistant("hi"));
	return session;
}

describe("committed-record reads of a pinned session", () => {
	it("reuse one read-only connection while pinned and still see every new commit", async () => {
		const session = persisted();
		const store = session.durableStore();
		const harness = await store.pin();
		let unpinned = false;
		cleanups.push(async () => {
			if (!unpinned) await store.unpin();
		});
		await session.refreshChanges();
		const opened = reads.opened;

		for (let index = 0; index < 50; index++) await session.refreshChanges();
		expect(reads.opened - opened).toBe(0);

		// A commit made after the reader opened is seen by the next read.
		const root = await harness.root(BACKGROUND_CONTEXT);
		const user = { role: "user", content: "written by the engine", timestamp: 3 } as const;
		await root.submit({ type: "write", entry: { kind: "pi.user", model: [user] } }, BACKGROUND_CONTEXT);
		const changes = await session.refreshChanges();
		expect(
			changes.added.map(
				(entry) => entry.type === "message" && entry.message.role === "user" && entry.message.content,
			),
		).toEqual(["written by the engine"]);
		expect(reads.opened - opened).toBe(0);

		unpinned = true;
		await store.unpin();
		// The reader closes with the Harness; reads after that open and close their own connection.
		expect(reads.closed).toBe(reads.opened);
		await session.refreshChanges();
		expect(reads.closed).toBe(reads.opened);
	});

	it("open the database at most once for the progress events of a turn", async () => {
		const made = tempDir("nek-session-reader-turn-");
		cleanups.push(made.cleanup);
		const manager = SessionManager.create(made.dir, made.dir);
		const harness = await createHarness({
			sessionManager: manager,
			tools: [],
			responses: [fauxAssistantMessage("delta data ".repeat(128))],
		});
		cleanups.push(() => harness.cleanup());
		cleanups.push(() => harness.session.dispose());
		await harness.session.prompt("warm up");
		harness.setResponses([fauxAssistantMessage("delta data ".repeat(128))]);
		const handle = Reflect.get(AgentSession.prototype, "_handleDurableEvent") as (event: unknown) => Promise<void>;
		let updates = 0;
		let opensDuringUpdates = 0;
		Reflect.set(harness.session, "_handleDurableEvent", async function (this: AgentSession, event: { type: string }) {
			if (event.type !== "message_update") return handle.call(this, event);
			updates++;
			const before = reads.opened;
			try {
				return await handle.call(this, event);
			} finally {
				opensDuringUpdates += reads.opened - before;
			}
		});
		await harness.session.prompt("offline probe");
		await harness.session.waitForIdle();
		expect(updates).toBeGreaterThan(1);
		expect(opensDuringUpdates).toBeLessThanOrEqual(1);
	});
});
