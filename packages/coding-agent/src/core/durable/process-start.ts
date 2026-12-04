/**
 * Process start times, which tell a live lock owner from a newer process that took over its PID.
 *
 * Windows offers no cheap source: Node cannot read another process's creation time and WMIC is being removed, so
 * the probe runs PowerShell, whose own start-up is most of its cost (measured: 0.3 s idle, 1-1.6 s with every core
 * busy, 3.4-5.4 s with twice as many busy processes as cores). Hence:
 * - one probe answers for many PIDs, so a session listing probes all of its holders at once;
 * - answers are cached. A process that started after a lock was written cannot own it, and any process that later
 *   takes over the PID starts later still, so that answer is never asked again; our own start never changes. Other
 *   answers are rechecked after a few seconds for display, and every time by a contested acquire;
 * - a probe that fails or outlives {@link PROBE_DEADLINE_MS} proves nothing: the holder counts as possibly alive.
 *   The deadline is far above the probe's latency on a loaded machine, so slowness waits for the answer instead of
 *   turning into a wrong one; only a hung probe ends unanswered.
 */

import { execFile, spawnSync } from "node:child_process";
import { join } from "node:path";

/** Longest a probe may run. Only a hung probe reaches it; a merely slow one answers well before. */
const PROBE_DEADLINE_MS = 10_000;
/** How long a display check trusts an answer that does not settle the question. */
const RECHECK_MS = 3_000;
/** How long a display check trusts a probe that gave no answer, so a hung probe does not stall every listing. */
const UNANSWERED_RECHECK_MS = 30_000;
/** Most PIDs one probe asks about, and most answers kept. */
const MAX_PIDS = 64;

/** Last probe answer for a PID: its start in epoch milliseconds, or `undefined` when the probe could not tell. */
type Answer = { readonly start: number | undefined; readonly checkedAt: number };

/** Answers by PID, oldest first; bounded by {@link MAX_PIDS}. */
const answers = new Map<number, Answer>();

/** Start times, in epoch milliseconds, of the PIDs a probe could inspect. */
type Probe = (pids: readonly number[]) => ReadonlyMap<number, number>;
let probeOverride: Probe | undefined;

/** Substitute the OS probe, or restore it with `undefined`, and forget every answer. For tests only. */
export function setProcessStartProbeForTests(probe: Probe | undefined): void {
	probeOverride = probe;
	answers.clear();
}

/**
 * Whether the process now at `pid` demonstrably started after a lock it holds was written at `createdAt`.
 * `fresh` asks the OS again unless the cached answer already settles it; display checks may reuse a recent answer.
 */
export function pidPostdatesLock(pid: number, createdAt: number, fresh: boolean): boolean {
	if (pid === process.pid && createdAt >= performance.timeOrigin) return false;
	const known = answers.get(pid);
	const settled = known?.start !== undefined && (known.start > createdAt || pid === process.pid);
	if (!settled && (fresh || needsProbe(pid, known))) record(pid, probeSync([pid]).get(pid));
	const start = answers.get(pid)?.start;
	return start !== undefined && start > createdAt;
}

/**
 * Probe, in one go, every PID whose start is not known yet, so the checks that follow find their answers cached.
 * Asynchronous: a listing waits for it without blocking the event loop.
 */
export async function primeProcessStarts(pids: Iterable<number>): Promise<void> {
	const wanted = [...new Set(pids)].filter((pid) => needsProbe(pid, answers.get(pid))).slice(0, MAX_PIDS);
	if (wanted.length === 0) return;
	const found = await probeAsync(wanted);
	for (const pid of wanted) record(pid, found.get(pid));
}

function needsProbe(pid: number, known: Answer | undefined): boolean {
	if (known === undefined) return true;
	if (pid === process.pid && known.start !== undefined) return false;
	const age = performance.now() - known.checkedAt;
	return age > (known.start === undefined ? UNANSWERED_RECHECK_MS : RECHECK_MS);
}

function record(pid: number, start: number | undefined): void {
	answers.delete(pid);
	if (answers.size >= MAX_PIDS) answers.delete(answers.keys().next().value!);
	answers.set(pid, { start, checkedAt: performance.now() });
}

function probeSync(pids: readonly number[]): ReadonlyMap<number, number> {
	if (probeOverride !== undefined) return probeOverride(pids);
	const command = probeCommand(pids);
	if (command === undefined) return new Map();
	const result = spawnSync(command.file, command.args, { ...command.options, encoding: "utf8" });
	return parseProbeOutput(result.stdout ?? "");
}

function probeAsync(pids: readonly number[]): Promise<ReadonlyMap<number, number>> {
	if (probeOverride !== undefined) return Promise.resolve(probeOverride(pids));
	const command = probeCommand(pids);
	if (command === undefined) return Promise.resolve(new Map());
	return new Promise((resolve) => {
		// A failed or timed-out probe still hands over what it printed before it stopped.
		execFile(command.file, command.args, { ...command.options, encoding: "utf8" }, (_error, stdout) => {
			resolve(parseProbeOutput(stdout ?? ""));
		});
	});
}

/** The OS command that prints one `<pid> <start>` line per PID it can inspect. */
function probeCommand(pids: readonly number[]) {
	const valid = pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0);
	if (valid.length === 0) return undefined;
	const options = { windowsHide: true, timeout: PROBE_DEADLINE_MS, maxBuffer: 64 * 1024 };
	if (process.platform === "win32") {
		const root = process.env.SystemRoot;
		if (!root) return undefined;
		// .NET directly, so no cmdlet module loads. A PID that is gone or cannot be inspected prints nothing.
		const script =
			`foreach($i in ${valid.join(",")}){try{"$i "+([DateTimeOffset]` +
			"[Diagnostics.Process]::GetProcessById($i).StartTime).ToUnixTimeMilliseconds()}catch{}}";
		return {
			file: join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
			args: ["-NoProfile", "-NonInteractive", "-Command", script],
			options,
		};
	}
	// lstart is rounded down to seconds; use UTC and the C locale so DST and localized dates are unambiguous.
	return {
		file: "/bin/ps",
		args: ["-p", valid.join(","), "-o", "pid=,lstart="],
		options: { ...options, env: { ...process.env, LC_ALL: "C", TZ: "UTC0" } },
	};
}

/**
 * Start times in a probe's output: epoch milliseconds (Windows) or a UTC `lstart` date (`ps`). Only complete lines
 * count, since a probe stopped at its deadline may have printed half of its last one.
 */
export function parseProbeOutput(stdout: string): Map<number, number> {
	const starts = new Map<number, number>();
	const lines = stdout.split("\n");
	lines.pop();
	for (const line of lines) {
		const match = /^\s*(\d+)\s+(.+?)\s*$/u.exec(line);
		if (match === null) continue;
		const value = match[2]!;
		const start = /^\d+$/u.test(value) ? Number(value) : Date.parse(`${value} GMT`);
		if (Number.isFinite(start)) starts.set(Number(match[1]), start);
	}
	return starts;
}
