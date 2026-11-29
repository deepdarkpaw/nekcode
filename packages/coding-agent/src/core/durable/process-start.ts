import { spawnSync } from "node:child_process";
import { join } from "node:path";

/** Query the kernel's creation time for a local PID. Failure to inspect it is not evidence that it is stale. */
function queryProcessStart(pid: number): number | undefined {
	if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
	const options = { encoding: "utf8", windowsHide: true, timeout: 2_000, maxBuffer: 4096 } as const;
	if (process.platform === "win32") {
		const root = process.env.SystemRoot;
		if (!root) return undefined;
		const result = spawnSync(
			join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`([DateTimeOffset](Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`,
			],
			options,
		);
		const value = result.stdout?.trim();
		return result.status === 0 && value && /^\d+$/u.test(value) ? Number(value) : undefined;
	}
	// lstart is rounded down to seconds; use UTC and the C locale so DST and localized dates are unambiguous.
	const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
		...options,
		env: { ...process.env, LC_ALL: "C", TZ: "UTC0" },
	});
	const start = Date.parse(`${result.stdout?.trim()} GMT`);
	return result.status === 0 && Number.isFinite(start) ? start : undefined;
}

// Snapshots and lists can inspect the same holder several times. Cache only for display; a contested acquire
// always checks again. A cached older incarnation can at worst briefly report a stale lock as still held.
const starts = new Map<number, { start: number | undefined; checkedAt: number }>();

/** Whether the current process at `pid` demonstrably started after this lock was written. */
export function pidPostdatesLock(pid: number, createdAt: number, fresh: boolean): boolean {
	if (pid === process.pid && createdAt >= performance.timeOrigin) return false;
	let entry = starts.get(pid);
	if (fresh || !entry || performance.now() - entry.checkedAt > 3_000) {
		entry = { start: queryProcessStart(pid), checkedAt: performance.now() };
		if (starts.size >= 64) starts.delete(starts.keys().next().value!);
		starts.set(pid, entry);
	}
	return entry.start !== undefined && entry.start > createdAt;
}
