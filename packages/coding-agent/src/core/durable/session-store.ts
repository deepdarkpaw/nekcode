import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Context } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
	type ContextEdit,
	type ConversationId,
	createRegistry,
	type EntryDraft,
	type EntryId,
	Harness,
	type HarnessSettings,
	MemoryStorage,
	type Registry,
	ROOT_CONVERSATION_ID,
	type Storage,
	type Tx,
} from "@earendil-works/pi-durable";
import { type SessionEntry, SessionInfoBuilder } from "../session-entries.ts";
import { acquireSessionLock, type SessionLock, sessionLockPath } from "./lock.ts";
import { HookedModels } from "./models.ts";
import { createSessionDatabase, StaleSessionPlacement, writePlansSync } from "./session-db.ts";
import type { EntryPlan } from "./session-format.ts";
import { type SidecarText, writeSidecar } from "./session-sidecar.ts";
import {
	EMPTY_SNAPSHOT_WATER,
	Placement,
	projectSnapshot,
	readSessionSnapshot,
	readSnapshotDelta,
	type SessionSnapshot,
	SnapshotProjection,
	SnapshotReader,
	type SnapshotWater,
} from "./session-snapshot.ts";
import { openSqliteStorage } from "./sqlite.ts";

/**
 * Harness options a host binds after the store opened its Harness: models, registry, and settings are switchable
 * objects the Harness reads at every use, so an engine attaches to the open Harness without reopening it.
 */
export class StoreHost {
	readonly models = new HookedModels(createModels(), {});
	readonly registry: Registry = createRegistry();
	settings: HarnessSettings = {};
	report: (error: unknown) => void = () => {};

	/** The settings object handed to the Harness: every read goes to the current `settings`. */
	readonly harnessSettings: HarnessSettings = createSwitchableSettings(() => this.settings);
}

function createSwitchableSettings(current: () => HarnessSettings): HarnessSettings {
	return {
		get extensions() {
			return current().extensions;
		},
		get stream() {
			return current().stream;
		},
		get retry() {
			return current().retry;
		},
		get compaction() {
			return current().compaction;
		},
		get progress() {
			return current().progress;
		},
		get toolExecution() {
			return current().toolExecution;
		},
		get steeringMode() {
			return current().steeringMode;
		},
		get followUpMode() {
			return current().followUpMode;
		},
		get toolErrorText() {
			return current().toolErrorText;
		},
	};
}

/**
 * A synchronous write committed its entries, but releasing the session lock afterwards failed. The entries are
 * stored, so callers keep them in memory and still surface the error.
 */
export class CommittedWriteError extends Error {
	constructor(path: string, cause: unknown) {
		super(
			`Session ${path} was written, but its lock could not be released: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		);
		this.name = "CommittedWriteError";
	}
}

/**
 * Stores of session paths in this process. A path keeps one store while anything uses it, so every `SessionManager`
 * of a session shares its write queue and pin; the map itself holds stores weakly: a store lives while a manager holds
 * it (see `SessionManager`) or while it is active (`activeStores`), and its key goes once it is collected.
 */
const stores = new Map<string, WeakRef<DurableSessionStore>>();
/** Stores an engine pinned, or that open or write through a Harness: held until their last owner closed them. */
const activeStores = new Set<DurableSessionStore>();
const collectedStores = new FinalizationRegistry<string>((key) => {
	if (stores.get(key)?.deref() === undefined) stores.delete(key);
});

function storeKey(path: string): string {
	return process.platform === "win32" ? path.toLowerCase() : path;
}

/**
 * Durable storage of one session, shared by every `SessionManager` of that session in this process.
 *
 * - While no engine has the session pinned, `write()` commits synchronously (`session-db.ts`), holding the session
 *   lock only for the write, so another process running an engine on the session makes it throw `SessionLockedError`.
 * - `pin()` opens a Harness and holds the lock until the last `unpin()`; writes meanwhile go through the Harness
 *   in order, and `flush()` waits for them.
 * - The first write of a session creates it atomically: a temporary database is written and renamed into place, so a
 *   crash leaves either no session or the whole one. Temporaries of dead processes are removed at the next creation.
 */
export class DurableSessionStore {
	readonly path: string | undefined;
	/** What the engine pinning this store binds; a closed store gets a fresh host, dropping the engine's closures. */
	host = new StoreHost();
	#lock: SessionLock | undefined;
	#memory: MemoryStorage | undefined;
	#harness: Harness | undefined;
	#opening: Promise<Harness> | undefined;
	/** Where pi entries live, valid while the database's next commit sequence is `#placementSeq`. */
	#placement: Placement | undefined;
	#placementSeq: number | undefined;
	#projection: SnapshotProjection | undefined;
	/** Listing summary of the session; it holds only the message texts not yet in the sidecar text file. */
	#summary: SessionInfoBuilder | undefined;
	/** What this store wrote to the sidecar text file; undefined until it writes it anew from a rebuilt summary. */
	#sidecarText: SidecarText | undefined;
	/** Read-only connection reused for committed-record reads while the store is pinned; closed with the Harness. */
	#reader: SnapshotReader | undefined;
	#pins = 0;
	#queue: EntryPlan[] = [];
	#drain: Promise<void> | undefined;
	#error: unknown;

	private constructor(path: string | undefined) {
		this.path = path;
	}

	/** The store of a session database path in this process. */
	static forPath(path: string): DurableSessionStore {
		const key = storeKey(path);
		let store = stores.get(key)?.deref();
		if (store === undefined) {
			store = new DurableSessionStore(path);
			stores.set(key, new WeakRef(store));
			collectedStores.register(store, key);
		}
		return store;
	}

	/** A store over memory, for sessions that are not persisted. */
	static inMemory(): DurableSessionStore {
		return new DurableSessionStore(undefined);
	}

	/** Whether an engine in this process has `path` open. */
	static isPinned(path: string): boolean {
		const store = stores.get(storeKey(path))?.deref();
		return store !== undefined && store.#pins > 0;
	}

	/** Borrow the pinned owner's independent reader. Never pin a file just to serve a GUI query. */
	static historyWitness(path: string): SnapshotReader | undefined {
		const store = stores.get(storeKey(path))?.deref();
		if (!store || store.#pins === 0) return undefined;
		store.#reader ??= new SnapshotReader(path, true);
		return store.#reader;
	}

	/** Whether the store of `path` is pinned, opening, or writing through a Harness, and so held by the process. */
	static isActive(path: string): boolean {
		const store = stores.get(storeKey(path))?.deref();
		return store !== undefined && activeStores.has(store);
	}

	/**
	 * Write entries in order. Synchronous unless the session is pinned or in memory, where they are committed through
	 * the Harness and `flush()` waits for them.
	 */
	write(plans: readonly EntryPlan[]): void {
		if (plans.length === 0) return;
		if (this.path === undefined || this.#pins > 0 || this.#harness !== undefined || this.#opening !== undefined) {
			this.#queue.push(...plans);
			this.#drain ??= this.#runQueue();
			return;
		}
		this.#writeSync(this.path, plans);
	}

	/** Observe completion without consuming the persistence owner's pending error (e.g. a read-only RPC ref). */
	async waitForWrites(): Promise<void> {
		while (this.#drain !== undefined) await this.#drain;
		if (this.#error !== undefined) throw this.#error;
	}

	/** Resolve when every write is committed; reject with the first write failure since the last flush. */
	async flush(): Promise<void> {
		while (this.#drain !== undefined) await this.#drain;
		const error = this.#error;
		this.#error = undefined;
		if (error !== undefined) throw error;
	}

	/** The open Harness, kept open with the session lock held until the matching `unpin()`. */
	async pin(context: Context = BACKGROUND_CONTEXT): Promise<Harness> {
		if (this.path !== undefined && this.#lock === undefined)
			this.#lock = acquireSessionLock(sessionLockPath(this.path));
		this.#pins++;
		if (this.path !== undefined) activeStores.add(this);
		try {
			await this.flush();
			return await this.#open(context);
		} catch (error) {
			await this.unpin();
			throw error;
		}
	}

	/** Release one pin; the last one flushes, closes the Harness, and releases the lock. */
	async unpin(): Promise<void> {
		this.#pins = Math.max(0, this.#pins - 1);
		if (this.#pins === 0) await this.close();
	}

	/** Conversation holding a pi entry, once known; the conversation an engine attaches to for a leaf. */
	conversationOf(piId: string): ConversationId | undefined {
		return this.#placement?.home.get(piId);
	}

	/** Flush, close the Harness, and release the lock. An in-memory store keeps its Harness: it holds the session. */
	async close(): Promise<void> {
		this.#closeReader();
		await this.flush();
		if (this.path === undefined) return;
		const harness = this.#harness;
		this.#harness = undefined;
		// Commits through the Harness advanced the database; placement is reread at the next write.
		this.#placement = undefined;
		// The Harness's own commits (inputs, answers, tool results) are not in the summary, so after it ran the summary
		// is rebuilt from the database before the sidecar describes it. Without a fresh summary no sidecar is written,
		// and listing rebuilds it from the database.
		let summaryFresh = harness === undefined;
		try {
			if (harness !== undefined) {
				await harness.close(BACKGROUND_CONTEXT);
				this.#reload(this.path);
				summaryFresh = true;
			}
		} finally {
			this.#projection = undefined;
			if (summaryFresh) this.#writeSidecar();
			try {
				this.#lock?.release();
				this.#lock = undefined;
			} finally {
				this.#retire();
			}
		}
	}

	/**
	 * Once the last owner closed the store, drop what it bound and cached: the engine's host closures, the placement and
	 * summary indexes (reread at the next write), and the process's strong hold, so a closed session's objects can go.
	 */
	#retire(): void {
		if (this.#pins > 0 || this.#harness !== undefined || this.#opening !== undefined || this.#drain !== undefined)
			return;
		this.host = new StoreHost();
		this.#placement = undefined;
		this.#placementSeq = undefined;
		this.#summary = undefined;
		this.#sidecarText = undefined;
		this.#projection = undefined;
		activeStores.delete(this);
	}

	/** Throws a plain error only when nothing was committed; a failure after the commit is a `CommittedWriteError`. */
	#writeSync(path: string, plans: readonly EntryPlan[]): void {
		const lock = this.#lock === undefined ? acquireSessionLock(sessionLockPath(path)) : undefined;
		try {
			if (!existsSync(path)) this.#create(path, plans);
			else this.#append(path, plans);
		} catch (error) {
			this.#projection = undefined;
			lock?.release();
			throw error;
		}
		this.#projection = undefined;
		try {
			lock?.release();
		} catch (error) {
			throw new CommittedWriteError(path, error);
		} finally {
			this.#writeSidecar();
		}
	}

	/** Write a new session to a temporary database and move it into place. */
	#create(path: string, plans: readonly EntryPlan[]): void {
		removeStaleTemporaries(path);
		const temporary = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
		const placement = new Placement();
		placement.tails.set(ROOT_CONVERSATION_ID, null);
		try {
			createSessionDatabase(temporary);
			const seq = writePlansSync(temporary, placement, plans, undefined);
			renameSync(temporary, path);
			this.#placement = placement;
			this.#placementSeq = seq;
		} catch (error) {
			rmSync(temporary, { force: true });
			throw error;
		}
		this.#summary = new SessionInfoBuilder();
		this.#sidecarText = undefined;
		for (const plan of plans) this.#summary.add(plan.source);
	}

	#append(path: string, plans: readonly EntryPlan[]): void {
		for (let attempt = 0; ; attempt++) {
			if (this.#placement === undefined) this.#reload(path);
			try {
				this.#placementSeq = writePlansSync(path, this.#placement!, plans, this.#placementSeq);
				for (const plan of plans) this.#summary?.add(plan.source);
				return;
			} catch (error) {
				// A failed write may have advanced placement in memory; reread it from the database.
				this.#placement = undefined;
				if (!(error instanceof StaleSessionPlacement) || attempt > 0) throw error;
			}
		}
	}

	#reload(path: string): void {
		this.#projection = new SnapshotProjection();
		this.#placement = undefined;
		this.#summary = new SessionInfoBuilder();
		this.#sidecarText = undefined;
		this.#applySnapshot(readSessionSnapshot(path));
	}

	/** Advance committed placement and summary independently of the placement a write transaction stages. */
	#applySnapshot(snapshot: SessionSnapshot): void {
		this.#projection ??= new SnapshotProjection();
		const delta = this.#projection.fold(snapshot);
		const committed = this.#projection.placement;
		if (this.#placement === undefined) this.#placement = committed.copy();
		else {
			for (const conversation of snapshot.conversations)
				this.#placement.tails.set(conversation.id, committed.tails.get(conversation.id) ?? null);
			for (const entry of delta.entries)
				this.#placement.record(entry.id, committed.durableIds.get(entry.id)!, committed.home.get(entry.id)!);
			this.#placement.headerWritten = committed.headerWritten;
		}
		this.#placementSeq = snapshot.nextSeq;
		if (this.#summary === undefined) {
			this.#summary = new SessionInfoBuilder();
			this.#sidecarText = undefined;
		}
		if (delta.header) this.#summary.add(delta.header);
		for (const entry of delta.entries) this.#summary.add(entry);
	}

	async #runQueue(): Promise<void> {
		try {
			while (this.#queue.length > 0) {
				const batch = this.#queue.splice(0);
				try {
					const harness = await this.#open(BACKGROUND_CONTEXT);
					this.#reloadPlacement();
					await commitPlans(harness, this.#placement!, batch, BACKGROUND_CONTEXT);
					this.#reloadPlacement();
					this.#writeSidecar();
				} catch (error) {
					this.#placement = undefined;
					this.#error ??= error;
					this.host.report(error);
				}
			}
		} finally {
			this.#drain = undefined;
		}
	}

	/**
	 * Read immutable committed rows only; both backends have indexed entry/conversation ranges. While pinned, reads share
	 * one read-only connection instead of opening the database for every progress event.
	 */
	readDelta(water: SnapshotWater): SessionSnapshot | undefined {
		if (this.path === undefined) return this.#memory?.readCommittedRecordsSince(water);
		if (this.#pins === 0) return readSnapshotDelta(this.path, water);
		this.#reader ??= new SnapshotReader(this.path, true);
		try {
			return this.#reader.readDelta(water);
		} catch (error) {
			this.#closeReader();
			throw error;
		}
	}

	#closeReader(): void {
		const reader = this.#reader;
		this.#reader = undefined;
		reader?.close();
	}

	/** Full snapshot facade retained for callers that explicitly initialize a memory projection. */
	async memorySnapshot(_context: Context = BACKGROUND_CONTEXT): Promise<SessionSnapshot | undefined> {
		return this.path === undefined ? this.readDelta(EMPTY_SNAPSHOT_WATER) : undefined;
	}

	#reloadPlacement(): void {
		const snapshot = this.readDelta(this.#projection?.water ?? EMPTY_SNAPSHOT_WATER);
		if (snapshot !== undefined) this.#applySnapshot(snapshot);
	}

	async #open(context: Context): Promise<Harness> {
		if (this.#harness !== undefined) return this.#harness;
		this.#opening ??= this.#openNow(context).finally(() => {
			this.#opening = undefined;
		});
		return this.#opening;
	}

	async #openNow(context: Context): Promise<Harness> {
		let storage: Storage;
		if (this.path === undefined) {
			this.#memory ??= new MemoryStorage();
			storage = this.#memory;
			if (this.#placement === undefined) {
				this.#placement = new Placement();
				this.#placement.tails.set(ROOT_CONVERSATION_ID, null);
			}
		} else {
			// Nothing written yet: create the session empty, then continue on it.
			if (!existsSync(this.path)) this.#create(this.path, []);
			this.#reload(this.path);
			storage = await openSqliteStorage(this.path);
		}
		const harness = await Harness.open(
			storage,
			{
				models: this.host.models,
				registry: this.host.registry,
				settings: this.host.harnessSettings,
				onReport: (error) => this.host.report(error),
			},
			context,
		);
		await harness.root(context);
		this.#harness = harness;
		return harness;
	}

	/**
	 * Bring the listing files up to date after a commit: append the message texts committed since the last write (the
	 * summary keeps only those), or write them anew after the summary was rebuilt from the database.
	 */
	#writeSidecar(): void {
		const path = this.path;
		const summary = this.#summary;
		if (path === undefined || summary === undefined) return;
		try {
			const modified = databaseModifiedMs(path);
			let text = writeSidecar(path, summary, this.#sidecarText, modified);
			if (text === undefined && summary.header !== undefined) {
				// The text file lost what this store wrote, and the summary no longer holds it: start over from the database.
				const rebuilt = new SessionInfoBuilder();
				for (const entry of projectSnapshot(readSessionSnapshot(path)).fileEntries) rebuilt.add(entry);
				this.#summary = rebuilt;
				text = writeSidecar(path, rebuilt, undefined, modified);
			}
			this.#sidecarText = text;
		} catch (error) {
			// A listing cache: listing rebuilds it from the database meanwhile, and the next write continues from what this
			// store last wrote.
			this.host.report(error);
		}
	}
}

/** Commit `plans` through the Harness, placing each entry in its conversation. */
async function commitPlans(
	harness: Harness,
	placement: Placement,
	plans: readonly EntryPlan[],
	context: Context,
): Promise<void> {
	let next = 0;
	while (next < plans.length) {
		next = await harness.commit(async (tx) => {
			// Durable forks only at committed entries: a fork at an entry of this commit waits for the next one.
			const staged = new Set<string>();
			let index = next;
			for (; index < plans.length; index++) {
				const plan = plans[index]!;
				if (plan.source.type === "session") {
					if (placement.headerWritten) continue;
					await tx.appendEntry(ROOT_CONVERSATION_ID, toDraft(plan, placement));
					placement.headerWritten = true;
					continue;
				}
				const entry = plan.source as SessionEntry;
				if (index > next && forksAtStaged(placement, entry, staged)) break;
				const conversationId = await conversationFor(tx, placement, entry, plan.continueAtTip);
				const record = await tx.appendEntry(conversationId, toDraft(plan, placement));
				placement.record(entry.id, record.id, conversationId);
				staged.add(entry.id);
			}
			return index;
		}, context);
	}
}

function parentOf(entry: SessionEntry): string | null {
	return entry.parentId === entry.id ? null : entry.parentId;
}

function forksAtStaged(placement: Placement, entry: SessionEntry, staged: ReadonlySet<string>): boolean {
	const parentId = parentOf(entry);
	return parentId !== null && staged.has(parentId) && placement.conversationEndingAt(parentId) === undefined;
}

/** Only an observed tip can advance under a queued append. Historical selections fork at the exact entry. */
async function conversationFor(
	tx: Tx,
	placement: Placement,
	entry: SessionEntry,
	continueAtTip = false,
): Promise<ConversationId> {
	const parentId = parentOf(entry);
	if (parentId !== null) {
		const continued = continueAtTip ? placement.home.get(parentId) : placement.conversationEndingAt(parentId);
		if (continued !== undefined) return continued;
		const at = placement.durableIds.get(parentId);
		const home = placement.home.get(parentId);
		if (at !== undefined && home !== undefined) {
			const fork = await tx.forkConversation(home, at, { ownership: { kind: "ownerless" } });
			placement.tails.set(fork.id, null);
			return fork.id;
		}
	} else if (placement.tails.get(ROOT_CONVERSATION_ID) === null) {
		return ROOT_CONVERSATION_ID;
	}
	const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
	placement.tails.set(created.id, null);
	return created.id;
}

function toDraft(plan: EntryPlan, placement: Placement): EntryDraft {
	const head =
		plan.head === undefined
			? undefined
			: plan.head === "self"
				? "self"
				: (placement.durableIds.get(plan.head) ?? "self");
	const edits: ContextEdit[] = [];
	for (const edit of plan.edits ?? []) {
		const target = placement.durableIds.get(edit.target);
		if (target === undefined) continue;
		edits.push(
			edit.action === "omit" ? { target, action: "omit" } : { target, action: "replace", messages: edit.messages },
		);
	}
	return {
		kind: plan.kind,
		data: plan.data,
		...(plan.model === undefined ? {} : { model: plan.model }),
		...(head === undefined ? {} : { head: head as EntryId | "self" }),
		...(edits.length === 0 ? {} : { edits }),
	};
}

/** Remove temporary databases a crashed creation of `path` left behind. */
export function removeStaleTemporaries(path: string): void {
	const directory = dirname(path);
	const prefix = `${basename(path)}.tmp-`;
	let names: string[];
	try {
		names = readdirSync(directory);
	} catch {
		return;
	}
	for (const name of names) {
		if (!name.startsWith(prefix)) continue;
		const pid = Number(name.slice(prefix.length).split("-")[0]);
		if (pid === process.pid || isAlive(pid)) continue;
		rmSync(join(directory, name), { force: true });
	}
}

function isAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Newest modification time of a session database and its write-ahead log. */
export function databaseModifiedMs(path: string): number {
	let modified = 0;
	for (const file of [path, `${path}-wal`]) {
		try {
			modified = Math.max(modified, statSync(file).mtimeMs);
		} catch {
			// Absent write-ahead log.
		}
	}
	return modified;
}
