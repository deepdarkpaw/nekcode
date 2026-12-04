import { existsSync } from "node:fs";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { sessionLockPath } from "../../src/core/durable/lock.ts";
import { DurableSessionStore } from "../../src/core/durable/session-store.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness } from "../suite/harness.ts";
import { assistant } from "./session-fixtures.ts";
import { durableSetup, openEngine, tempDir } from "./support.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function persistedSession(): SessionManager {
	const made = tempDir("nek-store-lifecycle-");
	cleanups.push(made.cleanup);
	const session = SessionManager.create("/work/project", made.dir);
	session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	session.appendMessage(assistant("hi"));
	return session;
}

describe("durable session store lifecycle", () => {
	it("unbinds the engine and drops its indexes and hold once the last owner closed the store", async () => {
		const session = persistedSession();
		const path = session.getSessionFile()!;
		const store = session.durableStore();
		const setup = durableSetup();
		const engine = await openEngine(setup, path, { store });
		const bound = store.host;
		const firstId = session.getEntries()[0]!.id;

		expect(DurableSessionStore.isActive(path)).toBe(true);
		expect(DurableSessionStore.isPinned(path)).toBe(true);
		expect(existsSync(sessionLockPath(path))).toBe(true);
		expect(store.conversationOf(firstId)).toBeDefined();

		await engine.close();

		expect(DurableSessionStore.isPinned(path)).toBe(false);
		expect(DurableSessionStore.isActive(path)).toBe(false);
		expect(existsSync(sessionLockPath(path))).toBe(false);
		// The engine's models, registry, settings, and report closures are no longer reachable from the store.
		expect(store.host).not.toBe(bound);
		bound.report = () => {
			throw new Error("the closed engine's report must not be called");
		};
		store.host.report(new Error("unbound"));
		// Placement and summary are dropped; the next write rereads them.
		expect(store.conversationOf(firstId)).toBeUndefined();
		const thirdId = session.appendMessage({ role: "user", content: "after close", timestamp: 3 });
		expect(store.conversationOf(thirdId)).toBeDefined();
		expect(SessionManager.open(path).getEntries()).toHaveLength(3);
	});

	it("keeps one store per path while a manager holds it, shared by every manager of the session", () => {
		const session = persistedSession();
		const path = session.getSessionFile()!;
		const store = session.durableStore();
		const other = SessionManager.open(path);

		expect(other.durableStore()).toBe(store);
		if (process.platform === "win32") expect(DurableSessionStore.forPath(path.toUpperCase())).toBe(store);
		// Synchronous writers never make a store active: only managers hold it.
		other.appendMessage({ role: "user", content: "from the other manager", timestamp: 2 });
		expect(DurableSessionStore.isActive(path)).toBe(false);
		expect(session.durableStore()).toBe(store);
	});

	it("keeps the store active while a second pin is open and retires it after the last unpin", async () => {
		const session = persistedSession();
		const path = session.getSessionFile()!;
		const store = session.durableStore();
		await store.pin();
		await store.pin();
		await store.unpin();
		expect(DurableSessionStore.isActive(path)).toBe(true);
		expect(DurableSessionStore.isPinned(path)).toBe(true);
		await store.unpin();
		expect(DurableSessionStore.isActive(path)).toBe(false);
		expect(existsSync(sessionLockPath(path))).toBe(false);
	});

	it("releases a disposed agent session's store", async () => {
		const made = tempDir("nek-store-lifecycle-agent-");
		cleanups.push(made.cleanup);
		const manager = SessionManager.create(made.dir, made.dir);
		const harness = await createHarness({
			sessionManager: manager,
			tools: [],
			responses: [fauxAssistantMessage("ok")],
		});
		cleanups.push(() => harness.cleanup());
		await harness.session.prompt("go");
		await harness.session.waitForIdle();
		const path = manager.getSessionFile()!;
		const store = manager.durableStore();
		const bound = store.host;
		expect(DurableSessionStore.isActive(path)).toBe(true);

		await harness.session.dispose();

		expect(DurableSessionStore.isActive(path)).toBe(false);
		expect(store.host).not.toBe(bound);
		expect(existsSync(sessionLockPath(path))).toBe(false);
	});
});
