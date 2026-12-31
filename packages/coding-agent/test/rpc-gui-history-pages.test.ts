import { createHash } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildGuiInfo } from "../src/cli/gui-info.ts";
import * as historyStorage from "../src/core/durable/history-storage.ts";
import { openHistoryStorage } from "../src/core/durable/history-storage.ts";
import { SnapshotReader } from "../src/core/durable/session-snapshot.ts";
import { setSqliteDriver } from "../src/core/durable/sqlite.ts";
import type { SessionEntry, SessionHeader } from "../src/core/session-entries.ts";
import type { GuiContext } from "../src/modes/rpc/gui/context.ts";
import { GUI_COMMAND_TYPES, handleGuiCommand } from "../src/modes/rpc/gui/handlers.ts";
import { readHistoryCommand } from "../src/modes/rpc/gui/history.ts";
import type { RpcHistoryCommand, RpcHistoryCommandResult } from "../src/modes/rpc/gui/history-protocol.ts";
import { NEK_CONTROL_COMMANDS } from "../src/modes/rpc/gui/protocol.ts";

const TMP = resolve(import.meta.dirname, "../../../.tmp/history-tests");
const TIME = "2026-11-01T00:00:00.000Z";
let root: string;
let ctx: GuiContext;
let sql: { text: string; args: unknown[] }[];
const header = (id: string): SessionHeader => ({ type: "session", version: 3, id, timestamp: TIME, cwd: "/workspace" });
function rounds(count: number): SessionEntry[] {
	const entries: SessionEntry[] = [];
	for (let i = 0; i < count; i++) {
		entries.push({
			type: "message",
			id: `u${i}`,
			parentId: entries.at(-1)?.id ?? null,
			timestamp: TIME,
			message: { role: "user", content: `round ${i}`, timestamp: 1 },
		});
		entries.push({
			type: "message",
			id: `a${i}`,
			parentId: `u${i}`,
			timestamp: TIME,
			message: {
				role: "assistant",
				content: [{ type: "text", text: `answer ${i}` }],
				api: "openai-responses",
				provider: "mock",
				model: "offline",
				stopReason: "stop",
				timestamp: 1,
				usage: {
					input: 2,
					output: 3,
					cacheRead: 4,
					cacheWrite: 5,
					totalTokens: 14,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
				},
			},
		});
	}
	return entries;
}
/** One user, 1000 process entries, then the actual final reply. */
function longRound(index = 0, body = "result 界😀"): SessionEntry[] {
	const [user, answer] = rounds(index + 1).slice(-2);
	const entries = [user];
	for (let i = 0; i < 1000; i++)
		entries.push({
			type: "message",
			id: `t${index}-${i}`,
			parentId: entries.at(-1)!.id,
			timestamp: TIME,
			message: {
				role: "toolResult",
				toolCallId: `call${index}-${i}`,
				toolName: "read",
				isError: false,
				timestamp: 1,
				content: [{ type: "text", text: body }],
			},
		});
	entries.push({ ...answer, parentId: entries.at(-1)!.id });
	return entries;
}
function sqlite(name: string, entries: SessionEntry[]): string {
	const path = join(root, `${name}.sqlite`);
	const db = new DatabaseSync(path);
	db.exec(
		"CREATE TABLE durable_schema(singleton INTEGER PRIMARY KEY,version INTEGER); INSERT INTO durable_schema VALUES(1,1); CREATE TABLE durable_metadata(singleton INTEGER PRIMARY KEY,next_seq INTEGER); INSERT INTO durable_metadata VALUES(1,10000); CREATE TABLE conversations(id INTEGER PRIMARY KEY,record TEXT); INSERT INTO conversations VALUES(1,'{\"id\":1}'); CREATE TABLE entries(id INTEGER PRIMARY KEY,conversation_id INTEGER,commit_seq INTEGER,record TEXT); CREATE INDEX entries_by_conversation ON entries(conversation_id,id DESC)",
	);
	db.exec("BEGIN");
	const insert = db.prepare("INSERT INTO entries VALUES(?,?,?,?)");
	insert.run(
		2,
		1,
		1,
		JSON.stringify({ id: 2, conversationId: 1, kind: "nek.session", data: { header: header(name) } }),
	);
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		const id = i + 3;
		const kind =
			entry.type === "message"
				? (({ user: "pi.user", assistant: "pi.assistant", toolResult: "pi.tool-result" } as Record<string, string>)[
						entry.message.role
					] ?? "nek.message")
				: `nek.${entry.type}`;
		const own = entry.type === "message" && ["user", "assistant", "toolResult"].includes(entry.message.role);
		const stored = own ? { ...entry, message: undefined } : entry;
		insert.run(
			id,
			1,
			id,
			JSON.stringify({
				id,
				conversationId: 1,
				kind,
				data: { entry: stored },
				...(own ? { model: [entry.message] } : {}),
			}),
		);
	}
	db.exec("COMMIT");
	db.close();
	return path;
}
function appendHistory(path: string, entries: SessionEntry[]): void {
	if (path.endsWith(".jsonl")) {
		for (const entry of entries) appendFileSync(path, `${JSON.stringify(entry)}\n`);
		return;
	}
	const db = new DatabaseSync(path);
	let id = Number((db.prepare("SELECT max(id) AS id FROM entries").get() as { id: number }).id);
	const insert = db.prepare("INSERT INTO entries VALUES(?,?,?,?)");
	for (const entry of entries) {
		id++;
		insert.run(id, 1, id, JSON.stringify({ id, conversationId: 1, kind: "nek.message", data: { entry } }));
	}
	db.close();
}
function jsonl(name: string, entries: SessionEntry[]): string {
	const path = join(root, `${name}.jsonl`);
	writeFileSync(path, `${JSON.stringify(header(name))}\n`);
	for (const entry of entries) appendFileSync(path, `${JSON.stringify(entry)}\n`);
	return path;
}
function read<C extends RpcHistoryCommand>(command: C): Extract<RpcHistoryCommandResult<C>, { ok: true }> {
	const result = readHistoryCommand(ctx, command);
	expect(result, JSON.stringify(result.ok ? "ok" : result)).toMatchObject({ ok: true });
	return result as Extract<RpcHistoryCommandResult<C>, { ok: true }>;
}
function error(command: RpcHistoryCommand, code: string): void {
	expect(readHistoryCommand(ctx, command)).toMatchObject({ ok: false, error: { code } });
}
function hash(path: string): string {
	const fd = openSync(path, "r");
	const digest = createHash("sha256");
	const buffer = Buffer.alloc(65536);
	try {
		for (;;) {
			const count = readSync(fd, buffer);
			if (!count) break;
			digest.update(buffer.subarray(0, count));
		}
	} finally {
		closeSync(fd);
	}
	return digest.digest("hex");
}
beforeEach(() => {
	mkdirSync(TMP, { recursive: true });
	root = mkdtempSync(join(TMP, "case-"));
	ctx = { mode: "control", cwd: root, session: undefined } as GuiContext;
	sql = [];
	setSqliteDriver({
		open: (path, options) => {
			const db = new DatabaseSync(path, { readOnly: options.readOnly });
			return {
				close: () => db.close(),
				exec: (text) => db.exec(text),
				prepare: (text) => {
					const stmt = db.prepare(text);
					return {
						get: (...args) => {
							sql.push({ text, args });
							return stmt.get(...args);
						},
						all: (...args) => {
							sql.push({ text, args });
							return stmt.all(...args);
						},
						run: (...args) => stmt.run(...args),
					};
				},
			};
		},
	});
});
afterEach(() => {
	setSqliteDriver({ open: (path, options) => new DatabaseSync(path, { readOnly: options.readOnly }) });
	rmSync(root, { recursive: true, force: true });
});

it("reuses SQLite metadata only across unchanged snapshots on the same live witness", () => {
	const path = sqlite("witness", rounds(40));
	const witness = new SnapshotReader(path, true);
	const scan = () => {
		sql.length = 0;
		const storage = openHistoryStorage(path, witness);
		try {
			return {
				count: storage.entries.length,
				scans: sql.filter((q) => q.text.includes("AS meta FROM entries")).length,
			};
		} finally {
			storage.close();
		}
	};
	try {
		expect(scan().scans).toBeGreaterThan(0);
		expect(scan()).toEqual({ count: 80, scans: 0 });
		const writer = new DatabaseSync(path);
		try {
			writer.exec("DELETE FROM entries WHERE id=(SELECT max(id) FROM entries)");
		} finally {
			writer.close();
		}
		// A raw edit does not advance durable_metadata.next_seq. A watermark-only cache is incorrect.
		const after = scan();
		expect(after.count).toBe(79);
		expect(after.scans).toBeGreaterThan(0);
		expect(scan()).toEqual({ count: 79, scans: 0 });
	} finally {
		witness.close();
	}
});

describe.each(["sqlite", "jsonl"] as const)("bounded GUI history %s", (format) => {
	const fixture = (name: string, entries: SessionEntry[]) =>
		format === "sqlite" ? sqlite(name, entries) : jsonl(name, entries);
	it("HO1 empty prefix observations survive append and are non-consuming on same-token retry", () => {
		const sessionPath = fixture("observation-empty", []);
		const before = hash(sessionPath);
		const initial = read({ type: "read_session_metadata", sessionPath });
		expect(initial.totalEntries).toBe(0);
		expect(initial.observationCursor).toEqual(expect.any(String));
		expect(
			read({ type: "read_history_page", sessionPath, view: "summary", observationCursor: initial.observationCursor })
				.observationCursor,
		).toBe(initial.observationCursor);
		expect(hash(sessionPath)).toBe(before);
		appendHistory(sessionPath, rounds(1));
		const appendedHash = hash(sessionPath);
		const appended = read({
			type: "read_session_metadata",
			sessionPath,
			observationCursor: initial.observationCursor,
		});
		expect(appended.totalEntries).toBe(2);
		expect(appended.branchRevision).not.toBe(initial.branchRevision);
		expect(appended.observationCursor).not.toBe(initial.observationCursor);
		for (let retry = 0; retry < 2; retry++) {
			expect(
				read({ type: "read_history_page", sessionPath, observationCursor: initial.observationCursor })
					.observationCursor,
			).toBe(appended.observationCursor);
			expect(
				read({ type: "read_session_metadata", sessionPath, observationCursor: appended.observationCursor })
					.observationCursor,
			).toBe(appended.observationCursor);
		}
		expect(hash(sessionPath)).toBe(appendedHash);
		expect(existsSync(`${sessionPath}.lock`)).toBe(false);
	});
	it("HO1 all history identities carry an append-safe observation within unchanged response budgets", () => {
		const entries = rounds(22);
		const answer = entries[43];
		if (answer.type !== "message" || answer.message.role !== "assistant")
			throw new Error("fixture assistant missing");
		answer.message.content = [{ type: "text", text: "observation body ".repeat(1000) }];
		entries.splice(2, 0, {
			type: "message",
			id: "old-spawn",
			parentId: "a0",
			timestamp: TIME,
			message: {
				role: "toolResult",
				toolCallId: "spawn-call",
				toolName: "subagent",
				content: [],
				isError: false,
				timestamp: 1,
				details: {
					subagent: {
						id: "observed-child",
						type: "explorer",
						description: "persisted",
						background: false,
						status: "completed",
						startedAt: 1,
					},
				},
			},
		});
		for (let index = 0; index < entries.length; index++) entries[index].parentId = entries[index - 1]?.id ?? null;
		const sessionPath = fixture("observation-append", entries);
		const page = read({ type: "read_history_page", sessionPath, maxBytes: 65536 });
		expect(page.olderCursor).toBeDefined();
		appendHistory(sessionPath, rounds(23).slice(-2));
		const beforeReads = hash(sessionPath);
		const metadata = read({ type: "read_session_metadata", sessionPath, observationCursor: page.observationCursor });
		expect(metadata.branchRevision).not.toBe(page.branchRevision);
		const commands: RpcHistoryCommand[] = [
			{ type: "read_session_metadata" },
			{ type: "read_history_page", view: "entries", beforeCursor: page.olderCursor },
			{ type: "read_history_page", view: "summary" },
			{ type: "read_history_page", view: "target", aroundEntryId: "a21" },
			{ type: "read_history_directory", query: "round", limit: 2 },
			{ type: "read_history_subagent", subagentId: "observed-child" },
			{ type: "read_history_subagent", limit: 1 },
		];
		for (const command of commands) {
			const request = {
				...command,
				id: "observation-budget",
				sessionPath,
				maxBytes: 65536,
				observationCursor: page.observationCursor,
			};
			const result = read(request);
			expect(result.observationCursor).toBe(metadata.observationCursor);
			expect(
				Buffer.byteLength(
					JSON.stringify({ id: request.id, type: "response", command: request.type, success: true, data: result }),
				),
			).toBeLessThanOrEqual(request.maxBytes);
		}
		error(
			{
				type: "read_session_metadata",
				sessionPath,
				observationCursor: page.observationCursor,
				branchRevision: page.branchRevision,
			},
			"STALE_CURSOR",
		);
		expect(
			read({ type: "read_session_metadata", sessionPath, observationCursor: page.observationCursor })
				.observationCursor,
		).toBe(metadata.observationCursor);
		expect(hash(sessionPath)).toBe(beforeReads);
		expect(existsSync(`${sessionPath}.lock`)).toBe(false);
	});
	it("HO2 observations reject prefix rewrite/truncation before body, target or directory projection", () => {
		for (const mutation of ["rewrite", "truncate"] as const) {
			const entries = rounds(3);
			const name = `observation-${mutation}`;
			const sessionPath = fixture(name, entries);
			const initial = read({ type: "read_session_metadata", sessionPath });
			if (format === "jsonl") {
				if (mutation === "truncate") entries.splice(2);
				else
					entries[0] = {
						...entries[0],
						type: "message",
						message: { role: "user", content: "rewritten prefix", timestamp: 1 },
					};
				writeFileSync(
					sessionPath,
					`${[header(name), ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
				);
			} else {
				const db = new DatabaseSync(sessionPath);
				if (mutation === "truncate") db.exec("DELETE FROM entries WHERE id>4");
				else {
					const row = db.prepare("SELECT record FROM entries WHERE id=3").get() as { record: string };
					const record = JSON.parse(row.record);
					record.model[0].content = "rewritten prefix";
					db.prepare("UPDATE entries SET record=? WHERE id=3").run(JSON.stringify(record));
				}
				db.close();
			}
			const beforeReads = hash(sessionPath);
			const open = historyStorage.openHistoryStorage;
			const bytes = vi.fn(() => {
				throw new Error("guard must reject before display/search/content reads");
			});
			const spy = vi
				.spyOn(historyStorage, "openHistoryStorage")
				.mockImplementation((path) => ({ ...open(path), bytes }));
			try {
				for (const command of [
					{ type: "read_history_page" },
					{ type: "read_history_page", view: "summary" },
					{ type: "read_history_page", view: "target", aroundEntryId: "u0" },
					{ type: "read_history_directory", query: "round" },
					{ type: "read_history_subagent" },
				] as const) {
					error({ ...command, sessionPath, observationCursor: initial.observationCursor }, "STALE_CURSOR");
				}
				expect(bytes).not.toHaveBeenCalled();
			} finally {
				spy.mockRestore();
			}
			const reset = read({ type: "read_session_metadata", sessionPath });
			if (mutation === "rewrite") expect(reset.leafId).toBe(initial.leafId);
			expect(
				read({ type: "read_session_metadata", sessionPath, observationCursor: reset.observationCursor })
					.observationCursor,
			).toBe(reset.observationCursor);
			error(
				{ type: "read_session_metadata", sessionPath, observationCursor: initial.observationCursor },
				"STALE_CURSOR",
			);
			expect(hash(sessionPath)).toBe(beforeReads);
		}
	});
	it("HO2 effective leaf-prefix switches reject even when the replacement branch is longer", () => {
		const sessionPath = fixture("observation-navigation", rounds(3));
		const fork = rounds(3).map((entry, index, entries) => ({
			...entry,
			id: `fork-${entry.id}`,
			parentId: index ? `fork-${entries[index - 1].id}` : "a0",
		}));
		if (format === "jsonl") appendHistory(sessionPath, fork);
		else {
			const db = new DatabaseSync(sessionPath);
			db.prepare("INSERT INTO conversations VALUES(?,?)").run(
				99,
				JSON.stringify({ id: 99, parent: { conversationId: 1, at: 4 } }),
			);
			fork.forEach((entry, index) => {
				const id = index + 9;
				db.prepare("INSERT INTO entries VALUES(?,?,?,?)").run(
					id,
					99,
					id,
					JSON.stringify({ id, conversationId: 99, kind: "nek.message", data: { entry } }),
				);
			});
			db.close();
		}
		let leaf = "a2";
		ctx = {
			...ctx,
			session: { sessionFile: sessionPath, sessionManager: { getLeafId: () => leaf } },
		} as unknown as GuiContext;
		const before = hash(sessionPath);
		const initial = read({ type: "read_session_metadata" });
		leaf = "fork-a2";
		error({ type: "read_session_metadata", observationCursor: initial.observationCursor }, "STALE_CURSOR");
		const reset = read({ type: "read_session_metadata" });
		expect(reset.totalEntries).toBeGreaterThan(initial.totalEntries);
		expect(
			read({ type: "read_history_page", view: "summary", observationCursor: reset.observationCursor }).leafId,
		).toBe(leaf);
		leaf = "a1";
		error({ type: "read_history_page", observationCursor: initial.observationCursor }, "STALE_CURSOR");
		leaf = "a2";
		expect(
			read({ type: "read_session_metadata", observationCursor: initial.observationCursor }).observationCursor,
		).toBe(initial.observationCursor);
		expect(hash(sessionPath)).toBe(before);
	});
	it("HO2 cloned sessions, wrong-kind, malformed and malicious observation tokens fail with typed errors", () => {
		const sessionPath = fixture("observation-malicious", rounds(22));
		const page = read({ type: "read_history_page", sessionPath, view: "summary" });
		const copied = join(root, `cloned.${format === "sqlite" ? "sqlite" : "jsonl"}`);
		copyFileSync(sessionPath, copied);
		const before = hash(sessionPath);
		error(
			{ type: "read_history_page", sessionPath: copied, observationCursor: page.observationCursor },
			"FOREIGN_CURSOR",
		);
		const [payload, signature] = page.observationCursor.split(".");
		const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
		const forged = `${Buffer.from(JSON.stringify({ ...parsed, count: 0 })).toString("base64url")}.${signature}`;
		const corrupted = `${payload}.${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`;
		const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
		const alternateSignature = signature.slice(0, -1) + alphabet[alphabet.indexOf(signature.at(-1)!) + 1];
		expect(Buffer.from(alternateSignature, "base64url")).toEqual(Buffer.from(signature, "base64url"));
		for (const value of [
			"",
			"not-a-token",
			"x".repeat(4097),
			`${page.observationCursor}!`,
			`${page.observationCursor}=`,
			`${page.observationCursor}.extra`,
			forged,
			corrupted,
			`${payload}.${alternateSignature}`,
			page.olderCursor!,
			false,
			null,
		]) {
			error({ type: "read_history_page", sessionPath, observationCursor: value as string }, "INVALID_CURSOR");
		}
		expect(
			read({ type: "read_session_metadata", sessionPath, observationCursor: page.observationCursor })
				.observationCursor,
		).toBe(page.observationCursor);
		expect(hash(sessionPath)).toBe(before);
		expect(hash(copied)).toBe(before);
	});
	it("HC1/HP1 latest 20 complete turns then 20/20/10; 1000-turn first page is fast and bounded", () => {
		const entries = rounds(70);
		const sessionPath = fixture("seventy", entries);
		let page = read({ type: "read_history_page", sessionPath });
		const pages = [page];
		const lengths = [page.turns.length];
		expect(page.turns[0].id).toBe("turn:u50");
		if (format === "sqlite")
			expect(
				sql
					.filter((call) => call.text.startsWith("SELECT substr(CAST(record AS BLOB)"))
					.every((call) => Number(call.args[2]) >= 103),
			).toBe(true);
		while (page.olderCursor) {
			page = read({ type: "read_history_page", sessionPath, beforeCursor: page.olderCursor });
			lengths.push(page.turns.length);
			pages.unshift(page);
		}
		expect(lengths).toEqual([20, 20, 20, 10]);
		for (const part of pages) {
			expect(JSON.stringify(part)).not.toMatch(/"(?:omissions|continuationCursor)":/u);
			for (const turn of part.turns) {
				const loaded = part.entries.filter((entry) => entry.turnId === turn.id);
				expect(loaded.map((entry) => entry.position)).toEqual([turn.position * 2, turn.position * 2 + 1]);
				expect(loaded.map((entry) => entry.entry)).toEqual(entries.slice(turn.position * 2, turn.position * 2 + 2));
				expect(loaded).toHaveLength(turn.entryCount);
			}
		}
		expect(pages.flatMap((part) => part.entries.map((entry) => entry.id))).toEqual(entries.map((entry) => entry.id));
		const thousand = fixture("thousand", rounds(1000));
		sql = [];
		const started = performance.now();
		const large = read({ type: "read_history_page", sessionPath: thousand });
		expect(performance.now() - started).toBeLessThan(5000);
		expect(large.turns).toHaveLength(20);
		expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThan(65536);
		if (format === "sqlite") {
			expect(sql.some((call) => /SELECT record FROM entries/iu.test(call.text))).toBe(false);
			const bodyReads = sql.filter((call) => call.text.startsWith("SELECT substr(CAST(record AS BLOB)"));
			expect(bodyReads.every((call) => Number(call.args[1]) <= 65536)).toBe(true);
			expect(bodyReads).toHaveLength(40);
		}
	});
	it("HC2/HC7 large assistant text, user images and tool bodies stay exact except display-only stripping", () => {
		const [user, answer] = rounds(1);
		if (
			user.type !== "message" ||
			user.message.role !== "user" ||
			answer.type !== "message" ||
			answer.message.role !== "assistant"
		)
			throw new Error("fixture");
		const text = `${'界\\"\n😀'.repeat(20000)}END`;
		const image = "abcd".repeat(75000);
		user.message.content = [
			{ type: "text", text: "user text\n".repeat(1000) },
			{ type: "image", data: image, mimeType: "image/png" },
		];
		answer.message.content = [
			{ type: "text", text, textSignature: "private text signature" },
			{
				type: "thinking",
				thinking: "exact thinking".repeat(1000),
				thinkingSignature: "private thinking signature",
				redacted: true,
			},
			{ type: "toolCall", id: "big-call", name: "bash", arguments: { command: "echo 界\n".repeat(1000) } },
		];
		answer.message.errorMessage = "exact error\n".repeat(1000);
		const tool: SessionEntry = {
			type: "message",
			id: "tool",
			parentId: answer.id,
			timestamp: TIME,
			message: {
				role: "toolResult",
				toolCallId: "big-call",
				toolName: "bash",
				isError: false,
				timestamp: 1,
				content: [
					{ type: "text", text: "long output 界😀\n".repeat(10000) },
					{ type: "image", data: "hidden".repeat(1000), mimeType: "image/jpeg" },
				],
				details: { exact: "tool details\n".repeat(2000), image: { data: "details data stays" } },
			},
		};
		const entries = [user, answer, tool];
		const expected = JSON.parse(JSON.stringify(entries));
		delete expected[1].message.content[0].textSignature;
		delete expected[1].message.content[1].thinkingSignature;
		delete expected[2].message.content[1].data;
		const sessionPath = fixture("complete-large", entries);
		const page = read({ type: "read_history_page", sessionPath, maxBytes: 2 * 1024 * 1024 });
		expect(page.entries.map((entry) => entry.entry)).toEqual(expected);
		expect(page.turns[0].header.entry).toEqual(user);
		expect(page.turns[0].header).toEqual(page.entries[0]);
		expect(page.entries[2].toolCallOrigin).toMatchObject({ entryId: "a0", toolCallId: "big-call", name: "bash" });
		const target = read({
			type: "read_history_page",
			sessionPath,
			view: "target",
			aroundEntryId: "tool",
			maxBytes: 2 * 1024 * 1024,
		});
		expect(target.entries.map((entry) => entry.entry)).toEqual([expected[0], expected[2]]);
	});
	it("HC2 compaction, bash and custom content/details retain complete persisted values", () => {
		const entries: SessionEntry[] = [
			...rounds(1),
			{
				type: "compaction",
				id: "compaction",
				parentId: "a0",
				timestamp: TIME,
				summary: "summary 界😀\n".repeat(5000),
				firstKeptEntryId: "u0",
				tokensBefore: 30000,
				details: { exact: "compaction details".repeat(1000) },
			},
			{
				type: "message",
				id: "bash",
				parentId: "compaction",
				timestamp: TIME,
				message: {
					role: "bashExecution",
					command: "echo test",
					output: "bash output 界😀\n".repeat(5000),
					exitCode: 0,
					cancelled: false,
					truncated: false,
					timestamp: 1,
				},
			},
			{
				type: "custom_message",
				id: "custom",
				parentId: "bash",
				timestamp: TIME,
				customType: "note",
				content: [{ type: "image", data: "custom image data".repeat(1000), mimeType: "image/png" }],
				display: true,
				details: { textSignature: "details are not content blocks", text: "custom details".repeat(1000) },
			},
		];
		const sessionPath = fixture("complete-other-bodies", entries);
		expect(read({ type: "read_history_page", sessionPath }).entries.map((entry) => entry.entry)).toEqual(entries);
	});
	it("HC3 byte budgets admit fewer whole turns newest-first and continue symmetrically after", () => {
		const entries = rounds(25);
		for (const entry of entries)
			if (entry.type === "message" && entry.message.role === "assistant")
				entry.message.content = [{ type: "text", text: '界😀\\"\n'.repeat(1000) }];
		const sessionPath = fixture("budget", entries);
		const latest = read({ type: "read_history_page", sessionPath, maxBytes: 65536, id: "budget-界😀" });
		expect(latest.turns.length).toBeGreaterThan(0);
		expect(latest.turns.length).toBeLessThan(20);
		expect(latest.turns.at(-1)?.position).toBe(24);
		const pages = [latest];
		let current = latest;
		while (current.olderCursor) {
			const older = read({
				type: "read_history_page",
				sessionPath,
				beforeCursor: current.olderCursor,
				maxBytes: 65536,
			});
			expect(older.turns.at(-1)!.position + 1).toBe(current.turns[0].position);
			pages.unshift(older);
			current = older;
		}
		expect(pages.flatMap((part) => part.entries.map((entry) => entry.entry))).toEqual(entries);
		const newer = read({ type: "read_history_page", sessionPath, afterCursor: current.newerCursor, maxBytes: 65536 });
		expect(newer.turns[0].position).toBe(current.turns.at(-1)!.position + 1);
		for (const part of [...pages, newer]) {
			expect(part.entries).toHaveLength(part.turns.length * 2);
			expect(part.turns.map((turn) => turn.position)).toEqual(
				Array.from({ length: part.turns.length }, (_, index) => part.turns[0].position + index),
			);
			expect(
				Buffer.byteLength(
					JSON.stringify({
						...(part === latest ? { id: "budget-界😀" } : {}),
						type: "response",
						command: "read_history_page",
						success: true,
						data: part,
					}),
				),
			).toBeLessThanOrEqual(65536);
		}
	});
	it("HC3 exact UTF8 envelope budget includes duplicated header, seed and both boundary cursors", () => {
		const entries = rounds(3);
		const answer = entries[3];
		if (answer.type !== "message" || answer.message.role !== "assistant") throw new Error("fixture");
		answer.message.content = [{ type: "text", text: '界😀\\"\n'.repeat(10000) }];
		const sessionPath = fixture("exact-envelope", entries);
		const command = {
			type: "read_history_page",
			sessionPath,
			aroundEntryId: "a1",
			turnLimit: 1,
			id: "页-界😀",
		} as const;
		const page = read(command);
		const size = Buffer.byteLength(
			JSON.stringify({ id: command.id, type: "response", command: command.type, success: true, data: page }),
		);
		expect(size).toBeGreaterThan(65536);
		expect(page).toMatchObject({
			hasOlder: true,
			hasNewer: true,
			seed: { model: { provider: "mock", modelId: "offline" } },
		});
		expect(read({ ...command, maxBytes: size })).toEqual(page);
		error({ ...command, maxBytes: size - 1 }, "RESPONSE_LIMIT");
	});
	it("HC4 chunk transport preserves one >12 MB SQLite turn, its boundary and digest", async () => {
		const entries = rounds(2);
		const answer = entries[3];
		if (answer.type !== "message" || answer.message.role !== "assistant") throw new Error("fixture");
		const text = "界😀".repeat(1850000);
		answer.message.content = [{ type: "text", text }];
		const sessionPath = sqlite("chunked", entries);
		const request = { id: "big", type: "read_history_page", sessionPath, maxBytes: 12 * 1024 * 1024 } as const;
		error(request, "RESPONSE_LIMIT");
		const parts: Buffer[] = [];
		let total = 0;
		const command = { ...request, chunked: 1 } as const;
		const response = await handleGuiCommand(
			command,
			{
				...ctx,
				emit(value) {
					const part = value as { type: string; id: string; offset: number; data: string };
					expect(part).toMatchObject({ type: "history_page_chunk", id: request.id, offset: total });
					const bytes = Buffer.from(part.data, "base64");
					expect(bytes.length).toBeLessThanOrEqual(32768);
					parts.push(bytes);
					total += bytes.length;
				},
			},
			{ reload: async () => ({ deferred: false, diagnostics: [] }) },
		);
		const encoded = Buffer.concat(parts);
		expect(response).toMatchObject({
			success: true,
			data: { kind: "history_page_end", bytes: total, sha256: createHash("sha256").update(encoded).digest("hex") },
		});
		const decoded = JSON.parse(encoded.toString());
		expect(decoded.turns).toHaveLength(1);
		expect(decoded.entries).toHaveLength(2);
		expect(decoded.hasOlder).toBe(true);
		expect(encoded.includes(text)).toBe(true);
		expect(read({ ...request, beforeCursor: decoded.olderCursor }).turns[0].position).toBe(0);
	});
	it("HC4 oversized anchor fails with position/size/budget and never partial data", () => {
		const entries = rounds(1);
		const answer = entries[1];
		if (answer.type !== "message" || answer.message.role !== "assistant") throw new Error("fixture");
		answer.message.content = [{ type: "text", text: "x".repeat(100000) }];
		const sessionPath = fixture("too-large", entries);
		const result = readHistoryCommand(ctx, { type: "read_history_page", sessionPath, maxBytes: 65536 });
		expect(result).toMatchObject({
			ok: false,
			error: { code: "RESPONSE_LIMIT", message: expect.stringMatching(/position 0.*\d+ bytes.*65536/u) },
		});
		expect(result).not.toHaveProperty("entries");
	});
	it("HC8 maxBytes validates 64 KiB through 32 MiB and turn limits stay 1..20", () => {
		const sessionPath = fixture("limits", rounds(1));
		for (const maxBytes of [65536, 4 * 1024 * 1024 + 1, 32 * 1024 * 1024]) {
			expect(read({ type: "read_history_page", sessionPath, maxBytes }).entries).toHaveLength(2);
		}
		for (const maxBytes of [65535, 32 * 1024 * 1024 + 1, 65536.5, Number.NaN])
			error({ type: "read_history_page", sessionPath, maxBytes }, "INVALID_REQUEST");
		for (const turnLimit of [0, 21, 1.5])
			error({ type: "read_history_page", sessionPath, turnLimit }, "INVALID_REQUEST");
	});
	it("HP5/HP6 stable directory, around, refetch, foreign/corrupt cursor and branch invalidation", () => {
		const entries = rounds(70);
		const sessionPath = fixture("branch", entries);
		const page = read({ type: "read_history_page", sessionPath });
		const around = read({ type: "read_history_page", sessionPath, aroundEntryId: "a55" });
		expect(around.entries.find((entry) => entry.id === "a55")?.position).toBe(
			page.entries.find((entry) => entry.id === "a55")?.position,
		);
		const single = read({ type: "read_history_page", sessionPath, view: "target", aroundEntryId: "a55" });
		expect(single.turns.map((turn) => turn.position)).toEqual([55]);
		expect(single.entries.map((entry) => entry.entry)).toEqual(entries.slice(110, 112));
		expect(single).toMatchObject({
			hasOlder: true,
			hasNewer: true,
			seed: { model: { provider: "mock", modelId: "offline" } },
		});
		expect(
			read({ type: "read_history_page", sessionPath, beforeCursor: single.olderCursor, turnLimit: 1 }).turns[0]
				.position,
		).toBe(54);
		expect(
			read({ type: "read_history_page", sessionPath, afterCursor: single.newerCursor, turnLimit: 1 }).turns[0]
				.position,
		).toBe(56);
		const target = read({ type: "read_history_directory", sessionPath, aroundEntryId: "u55", limit: 1 });
		expect(target.items[0]).toMatchObject({ entryId: "u55", turnId: "turn:u55", position: 110 });
		expect(
			read({ type: "read_history_directory", sessionPath, aroundEntryId: "a55", limit: 1 }).items[0].entryId,
		).toBe("u55");
		error({ type: "read_history_page", sessionPath, beforeCursor: "bad" }, "INVALID_CURSOR");
		error(
			{ type: "read_history_page", sessionPath: fixture("foreign", entries), beforeCursor: page.olderCursor },
			"FOREIGN_CURSOR",
		);
		if (format === "jsonl") {
			const appended = rounds(1)[0];
			appended.id = "append";
			appended.parentId = entries.at(-1)!.id;
			appendFileSync(sessionPath, `${JSON.stringify(appended)}\n`);
			expect(read({ type: "read_history_page", sessionPath, beforeCursor: page.olderCursor }).turns).toHaveLength(
				20,
			);
			writeFileSync(sessionPath, `${JSON.stringify(header("branch"))}\n${JSON.stringify(entries[0])}\n`);
		} else {
			const db = new DatabaseSync(sessionPath);
			db.exec("DELETE FROM entries WHERE id>3");
			db.close();
		}
		error({ type: "read_history_page", sessionPath, beforeCursor: page.olderCursor }, "STALE_CURSOR");
	});
	it("HP7 independent cumulative usage/selection and HP9 persisted subagent identity preserves spawn", () => {
		const entries = rounds(70);
		const fact = {
			id: "child-id",
			type: "explorer",
			description: "inspect",
			background: false,
			startedAt: 1,
			status: "running",
			sessionFile: join(root, "child.sqlite"),
			finalText: "must not leak",
		};
		for (const [index, status] of [
			[3, "running"],
			[9, "completed"],
		] as const)
			entries.splice(index, 0, {
				type: "message",
				id: `spawn-${index}`,
				parentId: null,
				timestamp: TIME,
				message: {
					role: "toolResult",
					toolCallId: "call",
					toolName: index === 3 ? "subagent" : "await",
					content: [],
					isError: false,
					timestamp: 1,
					details: index === 3 ? { subagent: { ...fact, status } } : { subagents: [{ ...fact, status }] },
				},
			});
		for (let i = 0; i < entries.length; i++) entries[i].parentId = entries[i - 1]?.id ?? null;
		const sessionPath = fixture("parent", entries);
		const meta = read({ type: "read_session_metadata", sessionPath });
		expect(meta.usage).toMatchObject({ input: 140, output: 210, cacheRead: 280, cacheWrite: 350, totalTokens: 980 });
		expect(meta.selection.model).toEqual({ provider: "mock", modelId: "offline" });
		expect(meta.children.count).toBe(1);
		expect(meta).not.toHaveProperty("entries");
		const child = read({ type: "read_history_subagent", sessionPath, subagentId: "child-id" });
		expect(child.subagent).toMatchObject({ spawnEntryId: "spawn-3", status: "completed", detached: true });
		expect(child.subagent).not.toHaveProperty("finalText");
		error({ type: "read_history_subagent", sessionPath, subagentId: "unrelated" }, "NOT_FOUND");
	});
	it("HC4 entry cap admits only complete turns, accepts exactly 2000 entries, rejects a larger anchor", () => {
		const entries = [...longRound(0), ...longRound(1)];
		for (let index = 0; index < entries.length; index++) entries[index].parentId = entries[index - 1]?.id ?? null;
		const sessionPath = fixture("entry-cap", entries);
		const page = read({ type: "read_history_page", sessionPath, maxBytes: 32 * 1024 * 1024 });
		expect(page.turns.map((turn) => turn.position)).toEqual([1]);
		expect(page.entries.map((entry) => entry.entry)).toEqual(entries.slice(1002));
		expect(read({ type: "read_history_page", sessionPath, beforeCursor: page.olderCursor }).entries).toHaveLength(
			1002,
		);
		const exact = [...longRound(0), ...longRound(1).slice(1, -3)];
		for (let index = 0; index < exact.length; index++) exact[index].parentId = exact[index - 1]?.id ?? null;
		expect(exact).toHaveLength(2000);
		const exactPath = fixture("exact-cap", exact);
		expect(
			read({ type: "read_history_page", sessionPath: exactPath, maxBytes: 32 * 1024 * 1024 }).entries,
		).toHaveLength(2000);
		appendHistory(exactPath, [{ ...exact.at(-1)!, id: "over-cap", parentId: exact.at(-1)!.id }]);
		error({ type: "read_history_page", sessionPath: exactPath, maxBytes: 32 * 1024 * 1024 }, "RESPONSE_LIMIT");
	});
	it("HC5 around admission anchors target then alternates older/newer and stops at the first nonfit", () => {
		const entries = rounds(12);
		for (const entry of entries)
			if (entry.type === "message" && entry.message.role === "assistant")
				entry.message.content = [{ type: "text", text: "x".repeat(18000) }];
		const sessionPath = fixture("around-admission", entries);
		const around = read({
			type: "read_history_page",
			sessionPath,
			aroundEntryId: "a6",
			turnLimit: 7,
			maxBytes: 65536,
		});
		expect(around.turns.map((turn) => turn.position)).toEqual([5, 6, 7]);
		expect(around.entries.map((entry) => entry.entry)).toEqual(entries.slice(10, 16));
		expect(around).toMatchObject({ hasOlder: true, hasNewer: true });
		expect(
			read({ type: "read_history_page", sessionPath, beforeCursor: around.olderCursor, turnLimit: 1 }).turns[0]
				.position,
		).toBe(4);
		expect(
			read({ type: "read_history_page", sessionPath, afterCursor: around.newerCursor, turnLimit: 1 }).turns[0]
				.position,
		).toBe(8);
		for (const [target, expected] of [
			[0, [0, 1, 2]],
			[11, [9, 10, 11]],
		] as const) {
			const edge = read({
				type: "read_history_page",
				sessionPath,
				aroundEntryId: `a${target}`,
				turnLimit: 7,
				maxBytes: 65536,
			});
			expect(edge.turns.map((turn) => turn.position)).toEqual(expected);
		}
		const older = entries[11];
		if (older.type !== "message" || older.message.role !== "assistant") throw new Error("fixture");
		older.message.content = [{ type: "text", text: "x".repeat(100000) }];
		const stopped = read({
			type: "read_history_page",
			sessionPath: fixture("around-stop", entries),
			aroundEntryId: "a6",
			maxBytes: 65536,
		});
		expect(stopped.turns.map((turn) => turn.position)).toEqual([6]);
		const anchor = entries[13];
		if (anchor.type !== "message" || anchor.message.role !== "assistant") throw new Error("fixture");
		anchor.message.content = [{ type: "text", text: "anchor".repeat(12000) }];
		error(
			{
				type: "read_history_page",
				sessionPath: fixture("around-anchor-too-large", entries),
				aroundEntryId: "a6",
				maxBytes: 65536,
			},
			"RESPONSE_LIMIT",
		);
	});
	it("HC6 target view returns complete header + target only for a 1000-entry live turn", () => {
		const entries = longRound(0);
		const target = entries[501];
		if (target.type !== "message" || target.message.role !== "toolResult") throw new Error("fixture");
		target.message.content = [{ type: "text", text: "deep 界😀".repeat(2000) }];
		const sessionPath = fixture("target-live", entries);
		sql = [];
		const command = {
			type: "read_history_page",
			sessionPath,
			view: "target",
			aroundEntryId: target.id,
			maxBytes: 65536,
		} as const;
		const page = read(command);
		expect(page).toMatchObject({
			view: "target",
			totalEntries: 1002,
			totalTurns: 1,
			hasOlder: false,
			hasNewer: false,
		});
		expect(page.turns).toHaveLength(1);
		expect(page.turns[0].entryCount).toBe(1002);
		expect(page.entries.map((entry) => entry.entry)).toEqual([entries[0], target]);
		if (format === "sqlite") {
			const reads = sql.filter((call) => call.text.startsWith("SELECT substr(CAST(record AS BLOB)"));
			expect(new Set(reads.map((call) => call.args[2]))).toEqual(new Set([3, 504]));
		}
		expect(read({ ...command, aroundEntryId: "u0", turnLimit: 1 }).entries).toHaveLength(1);
		error({ ...command, aroundEntryId: undefined }, "INVALID_REQUEST");
		error({ ...command, beforeCursor: "bad" }, "INVALID_REQUEST");
		error({ ...command, afterCursor: "bad" }, "INVALID_REQUEST");
		error({ ...command, turnLimit: 2 }, "INVALID_REQUEST");
		error({ ...command, aroundEntryId: "absent" }, "NOT_FOUND");
		target.message.content = [{ type: "text", text: "x".repeat(100000) }];
		error({ ...command, sessionPath: fixture("target-too-large", entries) }, "RESPONSE_LIMIT");
	});
	it("HP16 summary refreshes latest boundaries without body reads, projections or content refs", () => {
		const entries = longRound(0, "huge 界😀".repeat(2000));
		const sessionPath = fixture("summary-growth", entries);
		const open = historyStorage.openHistoryStorage;
		const bytes = vi.fn(() => {
			throw new Error("summary must not open display bodies");
		});
		const sourceSpy = vi
			.spyOn(historyStorage, "openHistoryStorage")
			.mockImplementation((path) => ({ ...open(path), bytes }));
		try {
			const summary = read({ type: "read_history_page", sessionPath, view: "summary" } as const);
			expect(summary).toMatchObject({ view: "summary", totalTurns: 1, totalEntries: 1002 });
			expect(summary).not.toHaveProperty("entries");
			expect(summary.turns[0]).toMatchObject({
				id: "turn:u0",
				userEntryId: "u0",
				entryCount: 1002,
				headerEntryId: "u0",
				headerPosition: 0,
			});
			expect(summary.turns[0]).not.toHaveProperty("header");
			expect(JSON.stringify(summary)).not.toContain("omissions");
			expect(JSON.stringify(summary)).not.toContain("huge");
			expect(bytes).not.toHaveBeenCalled();
			sourceSpy.mockRestore();
			if (format === "sqlite")
				expect(sql.some((call) => call.text.startsWith("SELECT substr(CAST(record AS BLOB)"))).toBe(false);
			const page = read({ type: "read_history_page", sessionPath, view: "target", aroundEntryId: "a0" });
			expect(page).toMatchObject({
				view: "target",
				branchRevision: summary.branchRevision,
				leafId: summary.leafId,
				watermark: summary.watermark,
			});
			expect(JSON.stringify(summary)).not.toContain("continuationCursor");
			expect(page.entries[0].id).toBe("u0");
			error(
				{ type: "read_history_page", sessionPath, view: "bad" } as unknown as RpcHistoryCommand,
				"INVALID_REQUEST",
			);
		} finally {
			sourceSpy.mockRestore();
		}
	}, 120000);
	it("HC6/HP16 long live append refreshes metadata and target bodies without loading the whole turn", () => {
		const entries = longRound();
		const sessionPath = fixture("live-boundaries", entries);
		const initial = read({ type: "read_history_page", sessionPath, view: "summary" });
		const growth = longRound(1)
			.slice(1)
			.map((entry) => ({ ...entry }));
		for (let i = 0; i < growth.length; i++) growth[i].parentId = growth[i - 1]?.id ?? entries.at(-1)!.id;
		appendHistory(sessionPath, growth);
		sql = [];
		const summary = read({ type: "read_history_page", sessionPath, view: "summary" });
		expect(summary).toMatchObject({ view: "summary", totalEntries: 2003, totalTurns: 1, leafId: "a1" });
		expect(summary.turns[0].entryCount).toBe(2003);
		expect(summary.branchRevision).not.toBe(initial.branchRevision);
		if (format === "sqlite")
			expect(sql.some((call) => call.text.startsWith("SELECT substr(CAST(record AS BLOB)"))).toBe(false);
		const latest = read({
			type: "read_history_page",
			sessionPath,
			view: "target",
			aroundEntryId: "a1",
			observationCursor: initial.observationCursor,
		});
		expect(latest.entries.map((entry) => entry.id)).toEqual(["u0", "a1"]);
		error({ type: "read_history_page", sessionPath }, "RESPONSE_LIMIT");
		expect(latest.entries.at(-1)?.id).toBe("a1");
		expect(latest.branchRevision).toBe(summary.branchRevision);
	});
	it("HP16 summary page navigation preserves 20-round boundaries, source identity and default entry callers", () => {
		const sessionPath = fixture("summary-pages", rounds(70));
		let summary = read({ type: "read_history_page", sessionPath, view: "summary" });
		const counts = [summary.turns.length];
		expect(summary.turns[0].id).toBe("turn:u50");
		const first = summary;
		while (summary.olderCursor) {
			summary = read({ type: "read_history_page", sessionPath, view: "summary", beforeCursor: summary.olderCursor });
			counts.push(summary.turns.length);
		}
		expect(counts).toEqual([20, 20, 20, 10]);
		const newer = read({ type: "read_history_page", sessionPath, view: "summary", afterCursor: summary.newerCursor });
		expect(newer.turns[0].id).toBe("turn:u10");
		const entries = read({ type: "read_history_page", sessionPath, view: "entries" });
		expect(entries.turns.map((turn) => turn.id)).toEqual(first.turns.map((turn) => turn.id));
		expect(entries.olderCursor).toBe(first.olderCursor);
		expect(entries.entries.length).toBeGreaterThan(0);
		const around = read({ type: "read_history_page", sessionPath, view: "summary", aroundEntryId: "a35" });
		expect(around.turns.some((turn) => turn.id === "turn:u35")).toBe(true);
		error({ type: "read_history_page", sessionPath, view: "summary", beforeCursor: "bad" }, "INVALID_CURSOR");
	});
	it("HP8 bounded request-local storage index; HP10 directory/search streams oversized content", () => {
		const entries = rounds(70);
		entries[0] = {
			...entries[0],
			type: "message",
			message: { role: "user", content: `${"x".repeat(90000)}needle-at-end`, timestamp: 1 },
		};
		const sessionPath = fixture("search", entries);
		const directory = read({ type: "read_history_directory", sessionPath, limit: 20 });
		expect(directory.items).toHaveLength(20);
		expect(directory.hasMore).toBe(true);
		expect(directory.items[0].preview.length).toBeLessThanOrEqual(256);
		const search = read({ type: "read_history_directory", sessionPath, query: "needle-at-end", limit: 1 });
		expect(search.items[0].entryId).toBe("u0");
		const index = openHistoryStorage(sessionPath);
		try {
			expect(JSON.stringify(index.entries).length).toBeLessThan(90000);
		} finally {
			index.close();
		}
	});
});

it("HP7/HP9 bounded child enumeration covers old children, stable resume anchors and branch-authorized cursors", () => {
	const entries = rounds(70);
	const facts: SessionEntry[] = Array.from({ length: 45 }, (_, i) => ({
		type: "message",
		id: `spawn-${i}`,
		parentId: null,
		timestamp: TIME,
		message: {
			role: "toolResult",
			toolCallId: `call-${i}`,
			toolName: "subagent",
			content: [],
			isError: false,
			timestamp: 1,
			details: {
				subagent: {
					id: `child-${i}`,
					type: "explorer",
					description: `old child ${i}`,
					background: false,
					status: "running",
					startedAt: i + 1,
					sessionFile: `/${"p".repeat(1800)}/child-${i}.sqlite`,
					finalText: "never enumerate final text",
				},
			},
		},
	}));
	entries.splice(2, 0, ...facts);
	entries.push({
		...facts[0],
		type: "message",
		id: "resume-update",
		message: {
			role: "toolResult",
			toolCallId: "resume",
			toolName: "subagent",
			content: [],
			isError: false,
			timestamp: 1,
			details: {
				subagent: {
					id: "child-0",
					type: "explorer",
					description: "resumed",
					background: false,
					status: "completed",
					startedAt: 100,
					finalText: "must not leak",
				},
			},
		},
	});
	for (let i = 0; i < entries.length; i++) entries[i].parentId = entries[i - 1]?.id ?? null;
	for (const sessionPath of [sqlite("enumerate", entries), jsonl("enumerate", entries)]) {
		const page = read({ type: "read_history_page", sessionPath });
		expect(page.entries.some((entry) => entry.id === "spawn-0")).toBe(false);
		let listing = read({ type: "read_history_subagent", sessionPath, limit: 20 });
		expect(listing).toMatchObject({ kind: "subagents", total: 45, count: 20, hasMore: true });
		expect(listing.subagents[0]).toMatchObject({
			id: "child-0",
			spawnEntryId: "spawn-0",
			spawnPosition: 2,
			status: "completed",
		});
		const firstCursor = listing.nextCursor!;
		const records = [...listing.subagents];
		const counts = [listing.count];
		while (listing.nextCursor) {
			listing = read({ type: "read_history_subagent", sessionPath, cursor: listing.nextCursor, limit: 20 });
			records.push(...listing.subagents);
			counts.push(listing.count);
		}
		expect(counts).toEqual([20, 20, 5]);
		expect(records[0].sessionFile).toBe(`/${"p".repeat(1800)}/child-0.sqlite`);
		const budgeted = read({ type: "read_history_subagent", sessionPath, limit: 100, maxBytes: 65536 });
		expect(budgeted.count).toBeLessThan(45);
		expect(budgeted.hasMore).toBe(true);
		expect(
			Buffer.byteLength(
				JSON.stringify({ type: "response", command: "read_history_subagent", success: true, data: budgeted }),
			),
		).toBeLessThanOrEqual(65536);
		expect(records.map((record) => record.id)).toEqual(Array.from({ length: 45 }, (_, i) => `child-${i}`));
		expect(JSON.stringify(records)).not.toContain("finalText");
		expect(read({ type: "read_history_subagent", sessionPath, subagentId: "child-0" }).subagent).toEqual(records[0]);
		error({ type: "read_history_subagent", sessionPath, limit: 101 }, "INVALID_REQUEST");
		error(
			{
				type: "read_history_subagent",
				sessionPath: sqlite(`foreign-enum-${sessionPath.endsWith("sqlite")}`, entries),
				cursor: firstCursor,
			},
			"FOREIGN_CURSOR",
		);
		const added: SessionEntry = {
			type: "message",
			id: "new-child",
			parentId: "resume-update",
			timestamp: TIME,
			message: {
				role: "toolResult",
				toolCallId: "new-call",
				toolName: "subagent",
				content: [],
				isError: false,
				timestamp: 1,
				details: {
					subagent: {
						id: "child-45",
						type: "explorer",
						description: "new",
						background: false,
						status: "running",
						startedAt: 200,
					},
				},
			},
		};
		if (sessionPath.endsWith("jsonl")) appendFileSync(sessionPath, `${JSON.stringify(added)}\n`);
		else {
			const db = new DatabaseSync(sessionPath);
			const { high } = db.prepare("SELECT max(id)+1 AS high FROM entries").get() as { high: number };
			db.prepare("INSERT INTO entries VALUES(?,?,?,?)").run(
				high,
				1,
				high,
				JSON.stringify({ id: high, conversationId: 1, kind: "pi.tool-result", data: { entry: added } }),
			);
			db.close();
		}
		const appended = read({ type: "read_history_subagent", sessionPath, cursor: firstCursor, limit: 100 });
		expect(appended.total).toBe(46);
		expect(appended.subagents.at(-1)?.id).toBe("child-45");
		ctx = {
			...ctx,
			session: { sessionFile: sessionPath, sessionManager: { getLeafId: () => "a0" } },
		} as unknown as GuiContext;
		error({ type: "read_history_subagent", sessionPath, cursor: firstCursor }, "STALE_CURSOR");
		expect(read({ type: "read_history_subagent", sessionPath }).total).toBe(0);
		ctx = { ...ctx, session: undefined };
	}
});

it("HP2 >64MiB SQLite and legacy JSONL stay read-only and first-page bodies stay bounded", () => {
	const entries = rounds(71);
	entries[0] = {
		...entries[0],
		type: "message",
		message: { role: "user", content: "x".repeat(65 * 1024 * 1024), timestamp: 1 },
	};
	for (const sessionPath of [sqlite("huge", entries), jsonl("huge-legacy", entries)]) {
		expect(statSync(sessionPath).size).toBeGreaterThan(64 * 1024 * 1024);
		const before = hash(sessionPath);
		const started = performance.now();
		const meta = read({ type: "read_session_metadata", sessionPath });
		const page = read({ type: "read_history_page", sessionPath });
		expect(meta.totalTurns).toBe(71);
		expect(page.turns).toHaveLength(20);
		expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(65536);
		expect(hash(sessionPath)).toBe(before);
		console.log(
			JSON.stringify({
				case: "HP2",
				format: sessionPath.endsWith("sqlite") ? "sqlite" : "jsonl",
				elapsedMs: Math.round(performance.now() - started),
				sourceBytes: statSync(sessionPath).size,
				payloadBytes: Buffer.byteLength(JSON.stringify(page)),
			}),
		);
	}
}, 120000);

it("HC2 complete tool arrays and derived custom messages preserve every displayed value", () => {
	const entries = rounds(1);
	const blocks = Array.from({ length: 3000 }, (_, i) => ({ type: "text" as const, text: `tool ${i} 界` }));
	entries.push({
		type: "message",
		id: "large-tool",
		parentId: "a0",
		timestamp: TIME,
		message: {
			role: "toolResult",
			toolCallId: "call",
			toolName: "read",
			isError: false,
			timestamp: 1,
			content: [...blocks, { type: "image", data: "a".repeat(10000), mimeType: "image/png" }],
		},
	});
	for (const sessionPath of [sqlite("blocks", entries), jsonl("blocks", entries)]) {
		const page = read({ type: "read_history_page", sessionPath });
		expect(page.entries.at(-1)!.entry.message).toMatchObject({
			content: [...blocks, { type: "image", mimeType: "image/png" }],
		});
		expect((page.entries.at(-1)!.entry.message as { content: unknown[] }).content.at(-1)).not.toHaveProperty("data");
	}
	const path = sqlite("derived", rounds(1));
	const db = new DatabaseSync(path);
	db.prepare("INSERT INTO entries VALUES(?,?,?,?)").run(
		5,
		1,
		5,
		JSON.stringify({
			id: 5,
			conversationId: 1,
			kind: "nek.message",
			data: {
				message: {
					role: "custom",
					customType: "large-note",
					display: true,
					content: "note".repeat(10000),
					details: { exact: "details".repeat(10000) },
				},
			},
		}),
	);
	db.close();
	const page = read({ type: "read_history_page", sessionPath: path });
	expect(page.entries.at(-1)!.entry).toMatchObject({
		type: "custom_message",
		customType: "large-note",
		content: "note".repeat(10000),
		details: { exact: "details".repeat(10000) },
	});
});

it("HC2/HC4 extra persisted members remain exact or reject as a whole, including full headers", () => {
	const entries = rounds(1);
	Object.assign(
		entries[0],
		Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`extra${i}`, "x".repeat(1000)])),
	);
	for (const sessionPath of [sqlite("members", entries), jsonl("members", entries)]) {
		error({ type: "read_history_page", sessionPath, maxBytes: 65536 }, "RESPONSE_LIMIT");
		const page = read({ type: "read_history_page", sessionPath, maxBytes: 2 * 1024 * 1024 });
		expect(page.turns[0].header.entry).toEqual(entries[0]);
		expect(page.entries[0].entry).toEqual(entries[0]);
	}
});

it("HP1/HP7 pre-user model/thinking entries do not add a 71st round or replace the real header", () => {
	const entries: SessionEntry[] = [
		{ type: "model_change", id: "model", parentId: null, timestamp: TIME, provider: "mock", modelId: "offline" },
		{ type: "thinking_level_change", id: "thinking", parentId: "model", timestamp: TIME, thinkingLevel: "high" },
		...rounds(70),
	];
	entries[2].parentId = "thinking";
	for (const sessionPath of [sqlite("preamble", entries), jsonl("preamble", entries)]) {
		let page = read({ type: "read_history_page", sessionPath });
		const counts = [page.turns.length];
		while (page.olderCursor) {
			page = read({ type: "read_history_page", sessionPath, beforeCursor: page.olderCursor });
			counts.push(page.turns.length);
		}
		expect(counts).toEqual([20, 20, 20, 10]);
		expect(page.totalTurns).toBe(70);
		expect(page.turns[0].header).toMatchObject({ id: "u0", position: 2 });
		expect(page.seed).toEqual({ model: { provider: "mock", modelId: "offline" }, thinkingLevel: "high" });
		expect(read({ type: "read_history_directory", sessionPath, limit: 1 }).items[0].entryId).toBe("u0");
	}
});

it("HP6/HP8 legacy v1/v2 migrate virtually with stable identities and no file repair", () => {
	for (const version of [1, 2]) {
		const path = join(root, `legacy-v${version}.jsonl`);
		const lines: Record<string, unknown>[] = [
			{ ...header(`legacy-${version}`), version: version === 1 ? undefined : 2 },
			...rounds(1).map((entry) => ({ ...entry })),
		];
		lines.push({
			type: "message",
			id: "hook",
			parentId: "a0",
			timestamp: TIME,
			message: { role: "hookMessage", customType: "old-note", content: "note", display: true, timestamp: 1 },
		});
		if (version === 1) {
			for (const line of lines.slice(1)) {
				delete line.id;
				delete line.parentId;
			}
			lines.push({
				type: "compaction",
				timestamp: TIME,
				summary: "summary",
				firstKeptEntryIndex: 1,
				tokensBefore: 10,
			});
		}
		writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n"));
		const before = hash(path);
		const page = read({ type: "read_history_page", sessionPath: path });
		expect(page.totalTurns).toBe(1);
		expect(page.entries[2].entry.message).toMatchObject({ role: "custom" });
		expect(read({ type: "read_history_page", sessionPath: path }).entries.map((entry) => entry.id)).toEqual(
			page.entries.map((entry) => entry.id),
		);
		if (version === 1) expect(page.entries[3].entry).toMatchObject({ firstKeptEntryId: page.entries[0].id });
		expect(hash(path)).toBe(before);
	}
});

it("HP6/HP7 projection seeds resolve calls/spawns outside the loaded page without fake entries", () => {
	const entries = rounds(70);
	const firstAnswer = entries[1];
	if (firstAnswer.type !== "message" || firstAnswer.message.role !== "assistant") throw new Error("fixture");
	firstAnswer.message.content = [
		{ type: "toolCall", id: "historic-call", name: "read", arguments: { path: "file.ts" } },
	];
	entries.push({
		type: "message",
		id: "late-result",
		parentId: "a69",
		timestamp: TIME,
		message: {
			role: "toolResult",
			toolCallId: "historic-call",
			toolName: "read",
			content: [{ type: "text", text: "result" }],
			isError: false,
			timestamp: 1,
		},
	});
	for (const sessionPath of [sqlite("context", entries), jsonl("context", entries)]) {
		const page = read({ type: "read_history_page", sessionPath });
		expect(page.entries.at(-1)?.toolCallOrigin).toEqual({
			entryId: "a0",
			position: 1,
			toolCallId: "historic-call",
			name: "read",
		});
		expect(page.entries.some((entry) => entry.id === "a0")).toBe(false);
		expect(page.seed.model).toEqual({ provider: "mock", modelId: "offline" });
	}
});

it("HP5 SQLite append preserves cursors; HP6 hidden fork ownership matches durable projection", () => {
	const sessionPath = sqlite("append", rounds(70));
	const page = read({ type: "read_history_page", sessionPath });
	const db = new DatabaseSync(sessionPath);
	db.prepare("INSERT INTO entries VALUES(?,?,?,?)").run(
		143,
		1,
		143,
		JSON.stringify({
			id: 143,
			conversationId: 1,
			kind: "pi.user",
			data: {},
			model: [{ role: "user", content: "appended", timestamp: 1 }],
		}),
	);
	db.close();
	expect(read({ type: "read_history_page", sessionPath, beforeCursor: page.olderCursor }).turns[0].id).toBe(
		"turn:u30",
	);
	const fork = sqlite("hidden", rounds(1));
	const forkDb = new DatabaseSync(fork);
	forkDb
		.prepare("INSERT INTO entries VALUES(?,?,?,?)")
		.run(5, 1, 5, JSON.stringify({ id: 5, conversationId: 1, kind: "nek.hidden-attachment", data: {} }));
	forkDb
		.prepare("INSERT INTO conversations VALUES(?,?)")
		.run(6, JSON.stringify({ id: 6, parent: { conversationId: 1, at: 5 } }));
	forkDb.prepare("INSERT INTO entries VALUES(?,?,?,?)").run(
		7,
		6,
		7,
		JSON.stringify({
			id: 7,
			conversationId: 6,
			kind: "pi.assistant",
			data: {},
			model: [
				{
					role: "assistant",
					content: [{ type: "text", text: "fork" }],
					provider: "mock",
					model: "offline",
					timestamp: 1,
				},
			],
		}),
	);
	forkDb.close();
	const forkPage = read({ type: "read_history_page", sessionPath: fork });
	expect(forkPage.entries.at(-1)).toMatchObject({ id: "n7", parentId: "a0", position: 2, turnId: "turn:u0" });
});

it.each([jsonl, sqlite])(
	"authorizes a foreground child only through its effective-branch launch link",
	(writeParent) => {
		const childDir = join(root, "subagents");
		mkdirSync(childDir);
		const child = join(childDir, "live.jsonl");
		const user = rounds(1)[0];
		const launch: SessionEntry = {
			type: "custom",
			customType: "nek.subagent_spawn",
			id: "launch",
			parentId: user.id,
			timestamp: TIME,
			data: { subagentSessionId: "child-id", subagentSessionFile: child },
		};
		const parent = writeParent("parent", [user, launch]);
		const content = (parentSession: string) =>
			`${JSON.stringify({ ...header("child-id"), parentSession })}\n${JSON.stringify(user)}\n`;
		writeFileSync(child, content(parent));
		expect(read({ type: "read_history_page", sessionPath: child }).sessionId).toBe("child-id");
		const other = join(childDir, "other.jsonl");
		writeFileSync(other, content(parent));
		error({ type: "read_history_page", sessionPath: other }, "FOREIGN_CURSOR");
		// Navigate the owner back before the launch. The record still exists on disk.
		ctx = {
			...ctx,
			session: { sessionFile: parent, sessionManager: { getLeafId: () => user.id } },
		} as unknown as GuiContext;
		error({ type: "read_history_page", sessionPath: child }, "FOREIGN_CURSOR");
	},
);

it("HP9 locked child history requires a persisted parent relation and never resumes it", () => {
	const parent = sqlite("parent-lock", rounds(1));
	const childDir = join(root, "subagents");
	mkdirSync(childDir);
	const child = join(childDir, "child.jsonl");
	writeFileSync(
		child,
		`${JSON.stringify({ ...header("child-id"), parentSession: parent })}\n${JSON.stringify(rounds(1)[0])}\n`,
	);
	error({ type: "read_history_page", sessionPath: child }, "FOREIGN_CURSOR");
	const db = new DatabaseSync(parent);
	db.prepare("INSERT INTO entries VALUES(?,?,?,?)").run(
		5,
		1,
		5,
		JSON.stringify({
			id: 5,
			conversationId: 1,
			kind: "pi.tool-result",
			data: {},
			model: [
				{
					role: "toolResult",
					toolName: "subagent",
					toolCallId: "spawn",
					timestamp: 1,
					content: [],
					details: {
						subagent: {
							id: "child-id",
							type: "explorer",
							description: "inspect",
							background: false,
							status: "running",
							sessionFile: child,
							startedAt: 1,
						},
					},
				},
			],
		}),
	);
	db.close();
	const lock = `${child}.lock`;
	writeFileSync(
		lock,
		JSON.stringify({ pid: process.pid, token: "test", createdAt: 1, hostname: "test-host", kind: "rpc" }),
	);
	const before = hash(lock);
	const meta = read({ type: "read_session_metadata", sessionPath: child });
	expect(meta.session.locked).toBe(true);
	expect(meta.lockedBy).toMatchObject({ pid: process.pid, kind: "rpc" });
	expect(read({ type: "read_history_page", sessionPath: child }).turns).toHaveLength(1);
	expect(hash(lock)).toBe(before);
});

it("HP4/HP8 malformed large legacy tokens and over-limit metadata fail visibly without repair", () => {
	const path = jsonl("invalid", rounds(1));
	appendFileSync(
		path,
		`{"type":"message","id":"broken","parentId":"a0","message":{"role":"user","content":"${"x".repeat(10000)}\\q"}}\n`,
	);
	const before = hash(path);
	error({ type: "read_session_metadata", sessionPath: path }, "INVALID_STORAGE");
	expect(hash(path)).toBe(before);
	const oversized = rounds(1);
	oversized[0].id = "a".repeat(3000);
	error({ type: "read_history_page", sessionPath: jsonl("over-limit", oversized) }, "INDEX_LIMIT");
	const valid = sqlite("empty-cursor", rounds(1));
	error({ type: "read_history_page", sessionPath: valid, beforeCursor: "" }, "INVALID_CURSOR");
	error({ type: "read_history_page", sessionPath: valid, beforeCursor: "bad", afterCursor: "bad" }, "INVALID_REQUEST");
});

it("HP10 decoded streaming search handles escaped Unicode and never joins unrelated strings", () => {
	const path = jsonl("escaped-search", rounds(1));
	appendFileSync(
		path,
		`{"type":"message","id":"search","parentId":"a0","timestamp":"${TIME}","message":{"role":"user","timestamp":1,"content":"${"x".repeat(9000)}\\u754c\\ud83d\\ude00END"}}\n`,
	);
	const found = read({ type: "read_history_directory", sessionPath: path, query: "界😀END" });
	expect(found.items.map((item) => item.entryId)).toEqual(["search"]);
	expect(read({ type: "read_history_directory", sessionPath: path, query: "a0message" }).items).toEqual([]);
});

it("HP11 persisted watermark/active leaf fencing and explicit foreign session selection", () => {
	const entries = rounds(70);
	const sessionPath = sqlite("active", entries);
	let leaf = entries.at(-1)!.id;
	ctx = {
		...ctx,
		session: { sessionFile: sessionPath, sessionManager: { getLeafId: () => leaf } },
	} as unknown as GuiContext;
	const page = read({ type: "read_history_page" });
	expect(page.watermark.entryId).toBe(142);
	leaf = "a10";
	error({ type: "read_history_page", beforeCursor: page.olderCursor }, "STALE_CURSOR");
	error({ type: "read_history_page", branchRevision: page.branchRevision }, "STALE_CURSOR");
	const foreign = sqlite("explicit", rounds(2));
	expect(read({ type: "read_session_metadata", sessionPath: foreign }).sessionId).toBe("explicit");
});
it("HC8 capability v2, removed commands, exported command table, control allowlist and handler agree", async () => {
	const info = buildGuiInfo({ agentDir: join(root, "agent"), cwd: root, entryPath: join(root, "cli.ts") });
	expect(info.capabilities).toEqual({
		historyPages: 2,
		historyPageChunks: 1,
		historyStream: 1,
		resources: 1,
		modelScope: 1,
		abortToolCall: 1,
		removeQueuedInput: 1,
	});
	expect(NEK_CONTROL_COMMANDS).not.toContain("set_history_stream");
	const sessionPath = sqlite("handler", rounds(1));
	for (const type of [
		"read_session_metadata",
		"read_history_page",
		"read_history_directory",
		"read_history_subagent",
	]) {
		expect(GUI_COMMAND_TYPES.has(type)).toBe(true);
		expect(NEK_CONTROL_COMMANDS).toContain(type);
	}
	for (const type of ["read_history_turn", "read_history_content", "unknown_history_command"]) {
		expect(GUI_COMMAND_TYPES.has(type)).toBe(false);
		expect(NEK_CONTROL_COMMANDS).not.toContain(type);
		expect(
			await handleGuiCommand({ type }, ctx, { reload: async () => ({ deferred: false, diagnostics: [] }) }),
		).toBeUndefined();
	}
	const result = await handleGuiCommand({ type: "read_history_page", sessionPath } as RpcHistoryCommand, ctx, {
		reload: async () => ({ deferred: false, diagnostics: [] }),
	});
	expect(result).toMatchObject({
		type: "response",
		command: "read_history_page",
		success: true,
		data: { ok: true, totalTurns: 1 },
	});
});
