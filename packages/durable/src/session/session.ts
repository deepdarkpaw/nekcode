import { type Context, type JsonValue, replicatedState } from "@earendil-works/chord";
import { awaitWithContext, withoutAbortSignal } from "@earendil-works/chord/context";
import { type Op, track } from "@earendil-works/chord/delta";
import {
	type AnyDocToken,
	addressId,
	checkRecordScope,
	checkRecordVersion,
	materializeDocument,
	resolveAddress,
} from "../documents.ts";
import { StorageRejected } from "../errors.ts";
import { idFromNumber } from "../ids.ts";
import type {
	CommitChange,
	CommitPublication,
	ConversationDocFamilyToken,
	ConversationDocToken,
	ConversationId,
	ConversationRecord,
	DocumentAddress,
	DocumentCommitChange,
	DocumentId,
	DocumentRecord,
	DocumentState,
	DocumentWatch,
	EntryId,
	JsonObject,
	RewindableConversationDocFamilyToken,
	RewindableConversationDocToken,
	Seq,
	Session,
	SessionDocFamilyToken,
	SessionDocToken,
	Storage,
	StorageWrite,
	TaskDocFamilyToken,
	TaskDocToken,
	TaskId,
	Tx,
} from "../types.ts";
import {
	CommittedStateSource,
	CommittedWatch,
	type ObservedDocumentValue,
	RETIREMENT_OPERATIONS,
} from "./observation.ts";
import { type LoadedDocument, Transaction, type TransactionHost, type TransactionScope } from "./transaction.ts";

/** Open a Session over one storage backend. `now` supplies its document retention clock (default `Date.now`). */
export function createSession(
	storage: Storage,
	options?: { readonly now?: () => number; readonly documentRetentionMs?: number },
): Session {
	const retention = options?.documentRetentionMs;
	return new SessionImpl(storage, options?.now, retention === undefined ? undefined : () => retention);
}

/** Default document retention: ten minutes, as for kept contexts. */
let defaultRetention = 600_000;

/** Internal, for tests: the retention of every Session that keeps the default, as a suite run with eviction at once. */
export function setDefaultDocumentRetention(ms: number): void {
	defaultRetention = ms;
}

/**
 * A retention as given, when it is a number of milliseconds, `0` or more (`Infinity` keeps documents); otherwise the
 * default.
 */
export function documentRetention(ms: number | undefined): number {
	return typeof ms === "number" && ms >= 0 ? ms : defaultRetention;
}

/** Longest delay `setTimeout` supports; a longer retention waits in several steps. */
const MAX_TIMER_DELAY = 2_147_483_647;

/**
 * Session kernel: one mutation line, the loaded document tracker cache, and committed publication.
 *
 * The cache is bounded by use: a document with no watch or document state attached leaves it once it was not read or
 * written for the retention period, and the next access loads it from Storage. Eviction runs as a job on the mutation
 * line, so no transaction ever holds a tracker that leaves.
 *
 * Only committed state is observable. Every commit callback, preparation, Storage settlement, adoption, and
 * publication enqueue runs while the line is held; listeners run later.
 */
export class SessionImpl implements Session {
	readonly #storage: Storage;
	readonly #documents = new Map<string, LoadedDocument>();
	/** Cached documents with no observer attached, by address, oldest use first, with the time of that use. */
	readonly #idleDocuments = new Map<string, number>();
	/** Observers attached per document incarnation (record ID); a cached incarnation with any is never evicted. */
	readonly #attachedDocuments = new Map<DocumentId, number>();
	readonly #clock: () => number;
	readonly #documentRetentionMs: () => number;
	/** The pending eviction: a timer for the oldest idle document, or a line job when the retention is 0. */
	#documentSweep: { readonly at: number; readonly timer: ReturnType<typeof setTimeout> | undefined } | undefined;
	#sweepJobs = 0;
	/** Set once a timer could not be unreferenced: then none is kept, and the end of each commit evicts what expired. */
	#documentTimersUnavailable = false;
	readonly #commitListeners = new Set<(publication: CommitPublication, context: Context) => void>();
	readonly #closeListeners = new Set<() => void>();
	readonly #host: TransactionHost;
	#tail: Promise<void> = Promise.resolve();
	#closing: Promise<void> | undefined;
	#poison: { readonly error: unknown } | undefined;

	constructor(
		storage: Storage,
		now: () => number = Date.now,
		documentRetentionMs: () => number | undefined = () => undefined,
	) {
		this.#storage = storage;
		// Cache bookkeeping must never change the outcome of the operation it follows: a clock or a retention setting
		// that throws counts as now, and as the default.
		this.#clock = () => {
			try {
				return now();
			} catch {
				return Date.now();
			}
		};
		this.#documentRetentionMs = () => {
			try {
				return documentRetention(documentRetentionMs());
			} catch {
				return documentRetention(undefined);
			}
		};
		this.#host = {
			storage,
			cached: (id) => {
				const cached = this.#documents.get(id);
				if (cached !== undefined) this.#touchDocument(id);
				return cached;
			},
			load: (definition, addressId, address, context) => this.#loadDocument(definition, addressId, address, context),
			install: (document) => {
				this.#documents.set(document.addressId, document);
				this.#touchDocument(document.addressId);
			},
			evict: (id, recordId) => {
				if (this.#documents.get(id)?.record.id === recordId) this.#dropDocument(id);
			},
			conversationCreated: (tx, record) => this.conversationCreated(tx, record),
		};
	}

	commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T> {
		return this.commitWith(change, context);
	}

	/**
	 * Internal commit exposing the concrete transaction and its internal operations, such as the reserved-ID root
	 * bootstrap and task replacement. `scope` sets the default `tx.createTask()` conversation and the task attributed to
	 * appended entries.
	 */
	commitWith<T>(change: (tx: Transaction) => T | Promise<T>, context: Context, scope?: TransactionScope): Promise<T> {
		try {
			this.#assertUsable();
		} catch (error) {
			return Promise.reject(error);
		}
		return this.#enqueue(() => this.#runCommit(change, context, scope));
	}

	/** Internal: run a read-only job on the mutation line so multi-read derivations observe one committed state. */
	readOnLine<T>(job: () => Promise<T>): Promise<T> {
		try {
			this.#assertUsable();
		} catch (error) {
			return Promise.reject(error);
		}
		return this.#enqueue(async () => {
			this.#assertHealthy();
			return job();
		});
	}

	/**
	 * Internal: a conversation document's current incarnation and value, for a job already running on the line (see
	 * `readOnLine()`). Absent documents are `undefined`.
	 */
	async conversationDocumentOnLine(
		token: ConversationDocToken<JsonObject>,
		conversationId: ConversationId,
		context: Context,
	): Promise<{ readonly record: DocumentRecord; readonly version: number; readonly value: JsonObject } | undefined> {
		const definition = token.definition;
		const resolved = resolveAddress(definition, [conversationId, context]);
		const loaded = await this.#loadDocument(definition, resolved.id, resolved.address, context);
		if (loaded === undefined) return undefined;
		checkRecordScope(definition, loaded.record);
		checkRecordVersion(definition, loaded.record, loaded.storedVersion);
		return { record: loaded.record, version: loaded.valueVersion, value: loaded.tracker.value };
	}

	snapshot<T extends JsonObject>(token: SessionDocToken<T>, context: Context): Promise<Readonly<T> | undefined>;
	snapshot<T extends JsonObject>(
		token: ConversationDocToken<T>,
		conversationId: ConversationId,
		context: Context,
	): Promise<Readonly<T> | undefined>;
	snapshot<T extends JsonObject>(
		token: TaskDocToken<T>,
		taskId: TaskId,
		context: Context,
	): Promise<Readonly<T> | undefined>;
	snapshot<T extends JsonObject, I extends JsonValue>(
		token: SessionDocFamilyToken<T, I>,
		key: string,
		context: Context,
	): Promise<Readonly<T> | undefined>;
	snapshot<T extends JsonObject, I extends JsonValue>(
		token: ConversationDocFamilyToken<T, I>,
		conversationId: ConversationId,
		key: string,
		context: Context,
	): Promise<Readonly<T> | undefined>;
	snapshot<T extends JsonObject, I extends JsonValue>(
		token: TaskDocFamilyToken<T, I>,
		taskId: TaskId,
		key: string,
		context: Context,
	): Promise<Readonly<T> | undefined>;
	async snapshot(token: AnyDocToken, ...args: readonly unknown[]): Promise<JsonObject | undefined> {
		this.#assertUsable();
		const definition = token.definition;
		const resolved = resolveAddress(definition, args);
		const context = args[resolved.nextArgument] as Context;
		const cached = this.#documents.get(resolved.id);
		if (cached?.valueVersion === definition.version) this.#touchDocument(resolved.id);
		const loaded =
			cached?.valueVersion === definition.version
				? cached
				: await this.#enqueue(async () => {
						this.#assertHealthy();
						return this.#loadDocument(definition, resolved.id, resolved.address, context);
					});
		if (loaded === undefined) return undefined;
		checkRecordScope(definition, loaded.record);
		checkRecordVersion(definition, loaded.record, loaded.storedVersion);
		return loaded.tracker.value;
	}

	documentState<T extends JsonObject>(
		token: SessionDocToken<T>,
		context: Context,
	): Promise<DocumentState<T> | undefined>;
	documentState<T extends JsonObject>(
		token: ConversationDocToken<T>,
		conversationId: ConversationId,
		context: Context,
	): Promise<DocumentState<T> | undefined>;
	documentState<T extends JsonObject>(
		token: TaskDocToken<T>,
		taskId: TaskId,
		context: Context,
	): Promise<DocumentState<T> | undefined>;
	documentState<T extends JsonObject, I extends JsonValue>(
		token: SessionDocFamilyToken<T, I>,
		key: string,
		context: Context,
	): Promise<DocumentState<T> | undefined>;
	documentState<T extends JsonObject, I extends JsonValue>(
		token: ConversationDocFamilyToken<T, I>,
		conversationId: ConversationId,
		key: string,
		context: Context,
	): Promise<DocumentState<T> | undefined>;
	documentState<T extends JsonObject, I extends JsonValue>(
		token: TaskDocFamilyToken<T, I>,
		taskId: TaskId,
		key: string,
		context: Context,
	): Promise<DocumentState<T> | undefined>;
	documentState(token: AnyDocToken, ...args: readonly unknown[]): Promise<DocumentState<JsonObject> | undefined> {
		try {
			this.#assertUsable();
			const definition = token.definition;
			const resolved = resolveAddress(definition, args);
			const context = args[resolved.nextArgument] as Context;
			return this.#enqueue(async () => {
				this.#assertHealthy();
				const loaded = await this.#loadDocument(definition, resolved.id, resolved.address, context);
				if (loaded === undefined) return undefined;
				const { observer: source, detach } = this.#attachDocument(
					definition,
					loaded,
					(value, release) => new CommittedStateSource<ObservedDocumentValue>(value, release),
				);
				try {
					return replicatedState(source) as DocumentState<JsonObject>;
				} catch (error) {
					detach();
					throw error;
				}
			});
		} catch (error) {
			return Promise.reject(error);
		}
	}

	watchDoc<T extends JsonObject>(token: SessionDocToken<T>, context: Context): Promise<DocumentWatch<T> | undefined>;
	watchDoc<T extends JsonObject>(
		token: ConversationDocToken<T>,
		conversationId: ConversationId,
		context: Context,
	): Promise<DocumentWatch<T> | undefined>;
	watchDoc<T extends JsonObject>(
		token: TaskDocToken<T>,
		taskId: TaskId,
		context: Context,
	): Promise<DocumentWatch<T> | undefined>;
	watchDoc<T extends JsonObject, I extends JsonValue>(
		token: SessionDocFamilyToken<T, I>,
		key: string,
		context: Context,
	): Promise<DocumentWatch<T> | undefined>;
	watchDoc<T extends JsonObject, I extends JsonValue>(
		token: ConversationDocFamilyToken<T, I>,
		conversationId: ConversationId,
		key: string,
		context: Context,
	): Promise<DocumentWatch<T> | undefined>;
	watchDoc<T extends JsonObject, I extends JsonValue>(
		token: TaskDocFamilyToken<T, I>,
		taskId: TaskId,
		key: string,
		context: Context,
	): Promise<DocumentWatch<T> | undefined>;
	async watchDoc(token: AnyDocToken, ...args: readonly unknown[]): Promise<DocumentWatch<JsonObject> | undefined> {
		this.#assertUsable();
		const definition = token.definition;
		const resolved = resolveAddress(definition, args);
		const context = args[resolved.nextArgument] as Context;
		const signal = context.abortSignal;
		let cancelled = signal?.aborted ?? false;
		const markCancelled = (): void => {
			cancelled = true;
		};
		signal?.addEventListener("abort", markCancelled, { once: true });
		try {
			const watch = await this.#enqueue(async () => {
				this.#assertHealthy();
				if (cancelled) throw cancellationError(signal!);
				const loaded = await this.#loadDocument(definition, resolved.id, resolved.address, context);
				if (cancelled) throw cancellationError(signal!);
				if (loaded === undefined) return undefined;
				return this.#attachDocument(
					definition,
					loaded,
					(value, release) => new CommittedWatch<ObservedDocumentValue>(value, release),
				).observer;
			});
			if (watch === undefined) return undefined;
			if (cancelled) {
				watch.cancel();
				throw cancellationError(signal!);
			}
			if (signal !== undefined) watch.observeCancellation(signal);
			return watch as DocumentWatch<JsonObject>;
		} finally {
			signal?.removeEventListener("abort", markCancelled);
		}
	}

	snapshotAsOf<T extends JsonObject>(
		token: RewindableConversationDocToken<T>,
		conversationId: ConversationId,
		at: EntryId,
		context: Context,
	): Promise<Readonly<T> | undefined>;
	snapshotAsOf<T extends JsonObject, I extends JsonValue>(
		token: RewindableConversationDocFamilyToken<T, I>,
		conversationId: ConversationId,
		key: string,
		at: EntryId,
		context: Context,
	): Promise<Readonly<T> | undefined>;
	async snapshotAsOf(token: AnyDocToken, ...args: readonly unknown[]): Promise<JsonObject | undefined> {
		this.#assertUsable();
		const definition = token.definition;
		const resolved = resolveAddress(definition, args);
		if (resolved.address.scope.kind !== "conversation") {
			throw new TypeError("Session.snapshotAsOf() requires a conversation document");
		}
		const conversationId = resolved.address.scope.conversationId;
		const atValue = args[resolved.nextArgument];
		if (typeof atValue !== "number" || !Number.isSafeInteger(atValue)) {
			throw new TypeError("Session.snapshotAsOf() requires an entry ID");
		}
		const at = idFromNumber<EntryId>(atValue);
		const context = args[resolved.nextArgument + 1] as Context;
		return this.#enqueue(async () => {
			this.#assertHealthy();
			const storedEntry = await this.#storage.entry(conversationId, at, context);
			if (storedEntry === undefined) {
				throw new Error(`Entry ${at} is not visible from conversation ${conversationId}`);
			}
			const address: DocumentAddress = {
				...resolved.address,
				scope: { kind: "conversation", conversationId: storedEntry.entry.conversationId },
			};
			const record = await this.#storage.findDocument(address, storedEntry.commitSeq, context);
			if (record === undefined) return undefined;
			const stored = await this.#storage.document(record.id, storedEntry.commitSeq, context);
			if (stored === undefined) {
				throw new Error(`Historical document ${record.id} (${record.kind}) cannot be read`);
			}
			return materializeDocument(definition, stored);
		});
	}

	close(context: Context): Promise<void> {
		if (this.#closing === undefined) {
			const cleanup = withoutAbortSignal(context);
			// Seal admission before anything else runs, then stop observers; admitted work settles before Storage closes.
			this.#closing = Promise.resolve()
				.then(() => this.beforeClose())
				.then(() =>
					this.#enqueue(async () => {
						this.#commitListeners.clear();
						this.#documents.clear();
						this.#idleDocuments.clear();
						this.#attachedDocuments.clear();
						await this.#storage.close(cleanup);
					}),
				);
			if (this.#documentSweep?.timer !== undefined) clearTimeout(this.#documentSweep.timer);
			this.#documentSweep = undefined;
			const listeners = [...this.#closeListeners];
			this.#closeListeners.clear();
			for (const listener of listeners) listener();
		}
		return awaitWithContext(this.#closing, context);
	}

	/**
	 * Runs inside every transaction that creates or forks a conversation, after the conversation record is staged. A
	 * plain Session stages nothing; a Harness stages its built-in documents.
	 */
	protected conversationCreated(_tx: Transaction, _record: ConversationRecord): Promise<void> {
		return Promise.resolve();
	}

	/** Runs after close seals admission and before the line closes Storage; must not reject. */
	protected beforeClose(): Promise<void> {
		return Promise.resolve();
	}

	/** Register a synchronous post-adoption listener. It must not throw, block, or call Session operations. */
	subscribeCommits(listener: (publication: CommitPublication, context: Context) => void): () => void {
		this.#assertUsable();
		this.#commitListeners.add(listener);
		return () => this.#commitListeners.delete(listener);
	}

	/** Register a listener called synchronously when close begins. It must not throw, block, or call Session operations. */
	subscribeClose(listener: () => void): () => void {
		this.#assertUsable();
		this.#closeListeners.add(listener);
		return () => this.#closeListeners.delete(listener);
	}

	/** Drop every loaded tracker on the mutation line; later access cold-loads from Storage. */
	unloadDocuments(): Promise<void> {
		return this.#enqueue(async () => {
			this.#documents.clear();
			this.#idleDocuments.clear();
		});
	}

	/**
	 * Internal, for tests: how many documents the cache holds, how many are idle, how many incarnations are pinned, and how
	 * many sweep jobs were queued on the line so far.
	 */
	get documentCacheSizes(): {
		readonly cached: number;
		readonly idle: number;
		readonly attached: number;
		readonly sweeps: number;
	} {
		return {
			cached: this.#documents.size,
			idle: this.#idleDocuments.size,
			attached: this.#attachedDocuments.size,
			sweeps: this.#sweepJobs,
		};
	}

	/** Note a use of a cached document: an unattached one becomes the newest idle one, and an eviction is scheduled. */
	#touchDocument(addressId: string): void {
		const cached = this.#documents.get(addressId);
		if (cached === undefined || this.#attachedDocuments.has(cached.record.id)) return;
		const now = this.#clock();
		const since = this.#idleDocuments.get(addressId);
		// A hot document moves to the back at most once per granule, a tenth of the retention up to 1 s: it may then leave
		// up to a granule early, which costs a reload, while a commit-heavy workload skips the reordering.
		if (since !== undefined && now - since < Math.min(1_000, this.#documentRetentionMs() / 10)) return;
		this.#idleDocuments.delete(addressId);
		this.#idleDocuments.set(addressId, now);
		// A pending sweep for the oldest document comes first unless the retention was shortened since; then it moves up.
		if (this.#documentSweep === undefined || this.#documentSweep.at > now + this.#documentRetentionMs()) {
			this.#scheduleDocumentSweep();
		}
	}

	#dropDocument(addressId: string): void {
		this.#documents.delete(addressId);
		this.#idleDocuments.delete(addressId);
	}

	/**
	 * Schedule the eviction of the oldest idle document: on the line at once when the retention is 0, otherwise when it
	 * expires, by a timer that never keeps the process alive. Where timers cannot be unreferenced, as in Cloudflare
	 * Workers, none is kept: the end of each commit evicts what expired.
	 */
	#scheduleDocumentSweep(): void {
		if (this.#closing !== undefined) return;
		const oldest = this.#idleDocuments.values().next();
		if (oldest.done === true) return;
		const at = oldest.value + this.#documentRetentionMs();
		if (this.#documentSweep !== undefined && this.#documentSweep.at <= at) return;
		if (this.#documentSweep?.timer !== undefined) clearTimeout(this.#documentSweep.timer);
		// The pending sweep stays set until its job runs, so touches while the line is busy queue no more.
		const sweep = { at, timer: undefined as ReturnType<typeof setTimeout> | undefined };
		const run = (): void => {
			this.#sweepJobs++;
			this.#enqueue(async () => {
				if (this.#documentSweep === sweep) this.#documentSweep = undefined;
				if (this.#closing === undefined) this.#sweepDocuments();
			}).catch(() => {});
		};
		const delay = at - this.#clock();
		this.#documentSweep = sweep;
		if (delay <= 0) {
			queueMicrotask(run);
			return;
		}
		if (this.#documentTimersUnavailable) {
			this.#documentSweep = undefined;
			return;
		}
		const timer = setTimeout(run, Math.min(delay, MAX_TIMER_DELAY));
		const unref = (timer as { unref?: unknown }).unref;
		if (typeof unref !== "function") {
			clearTimeout(timer);
			this.#documentTimersUnavailable = true;
			this.#documentSweep = undefined;
			return;
		}
		unref.call(timer);
		sweep.timer = timer;
	}

	/** On the line: evict the idle documents whose retention passed, oldest first, then schedule the next eviction. */
	#sweepDocuments(): void {
		const expired = this.#clock() - this.#documentRetentionMs();
		for (const [addressId, since] of this.#idleDocuments) {
			if (since > expired) break;
			this.#dropDocument(addressId);
		}
		this.#scheduleDocumentSweep();
	}

	/** Pin a cached incarnation for one observer; the returned release unpins it once, idle again after the last. */
	#pinDocument(addressId: string, recordId: DocumentId): () => void {
		this.#attachedDocuments.set(recordId, (this.#attachedDocuments.get(recordId) ?? 0) + 1);
		this.#idleDocuments.delete(addressId);
		let pinned = true;
		return () => {
			if (!pinned) return;
			pinned = false;
			const count = (this.#attachedDocuments.get(recordId) ?? 1) - 1;
			if (count > 0) {
				this.#attachedDocuments.set(recordId, count);
				return;
			}
			this.#attachedDocuments.delete(recordId);
			if (this.#documents.get(addressId)?.record.id === recordId) this.#touchDocument(addressId);
		};
	}

	async #runCommit<T>(
		change: (tx: Transaction) => T | Promise<T>,
		context: Context,
		scope?: TransactionScope,
	): Promise<T> {
		this.#assertHealthy();
		context.abortSignal?.throwIfAborted();
		const tx = new Transaction(this.#host, context, scope);
		let result: T;
		try {
			result = await change(tx);
		} catch (error) {
			await tx.settleFailure();
			this.#sweepDocuments();
			throw error;
		}
		let writes: readonly StorageWrite[];
		try {
			writes = await tx.settleSuccess();
		} catch (error) {
			// Settlement aborted every change already.
			this.#sweepDocuments();
			throw error;
		}
		if (writes.length === 0) {
			tx.discard();
			this.#sweepDocuments();
			return result;
		}
		let seq: Seq;
		try {
			// Once admitted, caller cancellation does not interrupt Storage settlement.
			seq = await this.#storage.commit(writes, withoutAbortSignal(context));
		} catch (error) {
			tx.discard();
			// Callback errors never reach this branch; StorageRejected alone guarantees that no batch effect committed.
			if (!(error instanceof StorageRejected)) this.#poison = { error };
			else this.#sweepDocuments();
			throw error;
		}
		let documents: DocumentCommitChange[];
		try {
			documents = tx.adopt(seq);
		} catch (error) {
			// Storage already committed; a failed adoption leaves memory behind durable state.
			this.#poison = { error };
			throw error;
		}
		for (const document of documents) this.#touchDocument(addressId(document.record));
		this.#publish(seq, writes, documents, context);
		this.#sweepDocuments();
		return result;
	}

	#publish(
		seq: Seq,
		writes: readonly StorageWrite[],
		documents: readonly DocumentCommitChange[],
		context: Context,
	): void {
		if (this.#commitListeners.size === 0) return;
		const changes: CommitChange[] = [];
		for (const write of writes) {
			switch (write.type) {
				case "conversation":
				case "entry":
				case "task":
				case "submission":
					changes.push(write);
			}
		}
		for (const document of documents) changes.push(document);
		const publication: CommitPublication = { seq, changes };
		for (const listener of [...this.#commitListeners]) listener(publication, context);
	}

	/**
	 * Attach an observer to one committed incarnation: check the definition, then forward this incarnation's committed
	 * changes and close. `detach` removes both subscriptions.
	 */
	#attachDocument<O extends CommittedStateSource | CommittedWatch>(
		definition: AnyDocToken["definition"],
		loaded: LoadedDocument,
		create: (value: JsonObject, detach: () => void) => O,
	): { observer: O; detach: () => void } {
		checkRecordScope(definition, loaded.record);
		checkRecordVersion(definition, loaded.record, loaded.storedVersion);
		let unsubscribeCommit = (): void => {};
		let unsubscribeClose = (): void => {};
		// Attached, the incarnation stays cached; once its last observer detaches, or it retires, it is idle again.
		const unpin = this.#pinDocument(loaded.addressId, loaded.record.id);
		const detach = (): void => {
			unsubscribeCommit();
			unsubscribeClose();
			unpin();
		};
		let observer: O;
		try {
			observer = create(loaded.tracker.value, detach);
		} catch (error) {
			unpin();
			throw error;
		}
		const observed = { version: loaded.valueVersion };
		unsubscribeCommit = this.subscribeCommits((publication, context) => {
			for (const change of publication.changes) {
				if (change.type !== "document" || change.record.id !== loaded.record.id) continue;
				// A document state's frames carry no caller cancellation; a watch observes its own cancellation.
				const frameContext = observer instanceof CommittedStateSource ? withoutAbortSignal(context) : context;
				const ops = observedOperations(observed, change);
				// A migration-only base changes nothing for an observer of the new version.
				if (ops.length === 0) continue;
				// A retired incarnation never changes again: its observers keep their last value but pin nothing.
				if (change.value === null) unpin();
				observer.advance(change.value, ops, frameContext);
			}
		});
		unsubscribeClose = this.subscribeClose(() => observer.closeSession());
		return { observer, detach };
	}

	async #loadDocument(
		definition: AnyDocToken["definition"],
		addressId: string,
		address: DocumentAddress,
		context: Context,
	): Promise<LoadedDocument | undefined> {
		const cached = this.#documents.get(addressId);
		// A tracker serves only tokens of the version its value was materialized for; others reload from Storage.
		if (cached?.valueVersion === definition.version) {
			this.#touchDocument(addressId);
			return cached;
		}
		if (cached !== undefined) this.#dropDocument(addressId);
		const record = await this.#storage.findDocument(address, "current", context);
		if (record === undefined) return undefined;
		const stored = await this.#storage.document(record.id, "current", context);
		if (stored === undefined) throw new Error(`Current document ${record.id} (${record.kind}) cannot be read`);
		const value = materializeDocument(definition, stored);
		const loaded: LoadedDocument = {
			addressId,
			record: stored.record,
			storedVersion: stored.version,
			valueVersion: definition.version,
			deltasSinceBase: stored.deltasSinceBase,
			tracker: track(value),
		};
		this.#documents.set(addressId, loaded);
		this.#touchDocument(addressId);
		return loaded;
	}

	#enqueue<T>(job: () => Promise<T>): Promise<T> {
		const run = this.#tail.then(job);
		this.#tail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	#assertUsable(): void {
		if (this.#closing !== undefined) throw new Error("Session is closed");
		this.#assertHealthy();
	}

	#assertHealthy(): void {
		if (this.#poison !== undefined) {
			throw new Error("Session is poisoned by a failed commit after storage admission; reopen it", {
				cause: this.#poison.error,
			});
		}
	}
}

/**
 * Operations an observer applies for one committed change. An observer hydrated under another definition version holds
 * a differently shaped value, so it receives the new value as a root replacement instead of operations for that shape.
 */
function observedOperations(
	observed: { version: number },
	change: Extract<DocumentCommitChange, { readonly type: "document" }>,
): readonly Op[] {
	if (change.value === null) return RETIREMENT_OPERATIONS;
	if (change.version === observed.version) return change.ops;
	observed.version = change.version!;
	return [["r", change.value]];
}

function cancellationError(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError");
}
