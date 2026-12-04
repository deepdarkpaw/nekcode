/**
 * How lock checks use the process start-time probe: what an unanswered probe means, which answers are reused, and
 * that a listing probes all holders at once. The OS probe is substituted; `rpc-gui-session-lock.test.ts` runs the
 * real one.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireSessionLock, isSessionLocked, SessionLockedError, sessionLockPath } from "../src/core/durable/lock.ts";
import { parseProbeOutput, setProcessStartProbeForTests } from "../src/core/durable/process-start.ts";
import type { ModelRuntime } from "../src/core/model-runtime.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createGuiContext } from "../src/modes/rpc/gui/context.ts";
import { listSessions } from "../src/modes/rpc/gui/sessions.ts";

describe("session lock start-time probe", () => {
	let root: string;
	let sessionDir: string;
	let cwd: string;
	const children: ChildProcess[] = [];
	/** PIDs each probe was asked about. */
	let probes: number[][];

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "nek-lock-probe-"));
		sessionDir = join(root, "sessions");
		cwd = join(root, "project");
		mkdirSync(cwd, { recursive: true });
		probes = [];
	});

	afterEach(async () => {
		setProcessStartProbeForTests(undefined);
		for (const child of children.splice(0)) {
			const exited = once(child, "exit");
			child.stdin?.end();
			await exited;
		}
		rmSync(root, { recursive: true, force: true });
	});

	/** Answer every probe with `startOf(pid)`, or leave the PID unanswered when it returns `undefined`. */
	function useProbe(startOf: (pid: number) => number | undefined): void {
		setProcessStartProbeForTests((pids) => {
			probes.push([...pids]);
			const starts = new Map<number, number>();
			for (const pid of pids) {
				const start = startOf(pid);
				if (start !== undefined) starts.set(pid, start);
			}
			return starts;
		});
	}

	/** A live process whose PID can own a lock. */
	async function liveProcess(): Promise<number> {
		const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
		children.push(child);
		await once(child, "spawn");
		return child.pid!;
	}

	async function createSession(): Promise<string> {
		const manager = SessionManager.create(cwd, sessionDir);
		manager.appendMessage({ role: "user", content: "lock me", timestamp: Date.now() });
		await manager.flush();
		return manager.getSessionFile()!;
	}

	function writeLock(sessionFile: string, pid: number, createdAt: number): string {
		const path = sessionLockPath(sessionFile);
		writeFileSync(path, JSON.stringify({ pid, token: "holder", createdAt, hostname: hostname(), kind: "tui" }));
		return path;
	}

	it("keeps a lock held when the probe cannot answer", async () => {
		const sessionFile = await createSession();
		const pid = await liveProcess();
		const path = writeLock(sessionFile, pid, Date.now() - 60_000);
		useProbe(() => undefined);

		expect(isSessionLocked(sessionFile)).toBe(true);
		expect(() => acquireSessionLock(path)).toThrow(SessionLockedError);
		expect(JSON.parse(readFileSync(path, "utf8")).token).toBe("holder");
	});

	it("reclaims without asking again once the PID is known to have started after the lock", async () => {
		const sessionFile = await createSession();
		const pid = await liveProcess();
		const path = writeLock(sessionFile, pid, Date.now() - 60_000);
		useProbe(() => Date.now());

		expect(isSessionLocked(sessionFile)).toBe(false);
		acquireSessionLock(path).release();
		expect(existsSync(path)).toBe(false);
		expect(probes).toEqual([[pid]]);
	});

	it("asks again on a contested acquire when the cached answer kept the lock", async () => {
		const sessionFile = await createSession();
		const pid = await liveProcess();
		const createdAt = Date.now();
		const path = writeLock(sessionFile, pid, createdAt);
		let start = createdAt - 1_000;
		useProbe(() => start);

		expect(isSessionLocked(sessionFile)).toBe(true);
		expect(isSessionLocked(sessionFile)).toBe(true);
		expect(probes).toHaveLength(1);
		// The holder exited and a newer process took over its PID.
		start = createdAt + 1_000;
		acquireSessionLock(path).release();
		expect(probes).toHaveLength(2);
	});

	it("reads its own start once", async () => {
		const sessionFile = await createSession();
		const path = writeLock(sessionFile, process.pid, 1);
		useProbe(() => performance.timeOrigin - 50);

		expect(isSessionLocked(sessionFile)).toBe(false);
		acquireSessionLock(path).release();
		writeLock(sessionFile, process.pid, 2);
		acquireSessionLock(path).release();
		expect(probes).toEqual([[process.pid]]);
	});

	it("probes every holder of a listing at once", async () => {
		const first = await createSession();
		const second = await createSession();
		const firstPid = await liveProcess();
		const secondPid = await liveProcess();
		const createdAt = Date.now();
		writeLock(first, firstPid, createdAt);
		writeLock(second, secondPid, createdAt);
		useProbe(() => createdAt - 1_000);
		const ctx = createGuiContext({
			mode: "control",
			cwd,
			agentDir: join(root, "agent"),
			settingsManager: SettingsManager.inMemory({ sessionDir }),
			modelRuntime: {} as unknown as ModelRuntime,
			emit: () => {},
		});

		const sessions = await listSessions(ctx, {});

		expect(sessions.map((session) => session.locked)).toEqual([true, true]);
		expect(probes).toHaveLength(1);
		expect(new Set(probes[0])).toEqual(new Set([firstPid, secondPid]));
	});

	it("reads only complete lines of a probe's output", () => {
		expect(parseProbeOutput("12 1700000000000\r\n34 17000")).toEqual(new Map([[12, 1700000000000]]));
		expect(parseProbeOutput("  56 Mon Nov 15 10:00:00 2021\n")).toEqual(
			new Map([[56, Date.parse("Mon Nov 15 10:00:00 2021 GMT")]]),
		);
		expect(parseProbeOutput("")).toEqual(new Map());
	});
});
