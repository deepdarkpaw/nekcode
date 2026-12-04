import { existsSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { executeBashWithOperations } from "../src/core/bash-executor.ts";
import { createLocalBashOperations } from "../src/core/tools/bash.ts";
import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";
import {
	type OutputFlowControl,
	OutputSpillFile,
	SPILL_HIGH_WATER_BYTES,
	SPILL_MAX_QUEUED_BYTES,
} from "../src/core/tools/output-spill.ts";

const MB = 1024 * 1024;
const files: string[] = [];

afterEach(async () => {
	await Promise.all(files.splice(0).map((path) => rm(path, { force: true })));
});

function spillFile(prefix = "pi-spill-test"): OutputSpillFile {
	const spill = new OutputSpillFile(prefix);
	files.push(spill.path);
	return spill;
}

/** A consumer that pauses once `pauseAfter` chunks arrived and resumes when `resume()` is called. */
function pausingFlow(pauseAfter: number) {
	let chunks = 0;
	let paused = false;
	let listener: (() => void) | undefined;
	const flow: OutputFlowControl = {
		get paused() {
			return paused;
		},
		onResume(next) {
			if (paused) listener = next;
			else next();
		},
	};
	return {
		flow,
		received: () => chunks,
		count: () => {
			chunks++;
			if (chunks === pauseAfter) paused = true;
		},
		resume: () => {
			paused = false;
			const next = listener;
			listener = undefined;
			next?.();
		},
	};
}

describe("OutputSpillFile", () => {
	it("pauses past the high-water mark and resumes once the disk caught up", async () => {
		const spill = spillFile();
		const chunk = Buffer.alloc(64 * 1024, "a");
		let written = 0;
		while (!spill.paused) {
			spill.write(chunk);
			written += chunk.length;
		}
		expect(written).toBeGreaterThanOrEqual(SPILL_HIGH_WATER_BYTES);
		await new Promise<void>((resolve) => spill.onResume(resolve));
		expect(spill.paused).toBe(false);
		await spill.close();
		expect(spill.incomplete).toBeUndefined();
		expect(statSync(spill.path).size).toBe(written);
	});

	it("does not save what a producer keeps sending past the queue limit, and says so", async () => {
		const spill = spillFile();
		const chunk = Buffer.alloc(MB, "b");
		const total = SPILL_MAX_QUEUED_BYTES + 4 * MB;
		for (let written = 0; written < total; written += chunk.length) spill.write(chunk);
		await spill.close();
		expect(spill.incomplete).toBe("4.0MB arrived faster than it could be saved");
		expect(statSync(spill.path).size).toBe(SPILL_MAX_QUEUED_BYTES);
	});

	it("reports a write error instead of throwing", async () => {
		const spill = spillFile("pi-spill-missing-dir/nested");
		spill.write("lost");
		await spill.close();
		expect(spill.incomplete).toMatch(/^could not be saved: ENOENT/);
		expect(existsSync(spill.path)).toBe(false);
	});

	it("bounds what the accumulator queues for its full-output file", async () => {
		const output = new OutputAccumulator({ maxBytes: 1024, tempFilePrefix: "pi-spill-test" });
		const chunk = Buffer.alloc(MB, "c");
		for (let index = 0; index < 20; index++) output.append(chunk);
		output.finish();
		const snapshot = output.snapshot({ persistIfTruncated: true });
		if (snapshot.fullOutputPath) files.push(snapshot.fullOutputPath);
		expect(output.paused).toBe(true);
		await output.closeTempFile();
		expect(output.fullOutputIncomplete).toBe("4.0MB arrived faster than it could be saved");
		expect(statSync(snapshot.fullOutputPath!).size).toBe(16 * MB);
	});
});

describe("flow control of local shell output", () => {
	// Five chunks 30 ms apart; the process then stays alive for 900 ms. (Node resumes a child's stdio when it exits,
	// so backpressure applies while the command runs.)
	const chunkScript =
		"let i=0;const t=setInterval(()=>{process.stdout.write('chunk'+i+'\\n');if(++i===5){clearInterval(t);setTimeout(()=>{},900)}},30)";

	it("stops reading while the consumer is paused", async () => {
		const consumer = pausingFlow(1);
		const arrivals: Array<{ text: string; afterResume: boolean }> = [];
		let resumed = false;
		const exec = createLocalBashOperations().exec(`node -e "${chunkScript}"`, process.cwd(), {
			onData: (data) => {
				arrivals.push({ text: data.toString(), afterResume: resumed });
				consumer.count();
			},
			flow: consumer.flow,
		});
		// The child writes its five chunks long before the consumer resumes, and still runs then.
		await new Promise((resolve) => setTimeout(resolve, 600));
		resumed = true;
		consumer.resume();
		expect(await exec).toEqual({ exitCode: 0 });
		expect(arrivals.map((arrival) => arrival.text).join("")).toBe(
			Array.from({ length: 5 }, (_, index) => `chunk${index}\n`).join(""),
		);
		// Nothing was read while paused: everything after the first chunk arrived after the resume.
		expect(arrivals.slice(1).every((arrival) => arrival.afterResume)).toBe(true);
	});

	it("an aborted command is not held back by a consumer that never resumes", async () => {
		const consumer = pausingFlow(1);
		const controller = new AbortController();
		const exec = createLocalBashOperations().exec(
			`node -e "setInterval(()=>process.stdout.write('x'.repeat(1000)),5)"`,
			process.cwd(),
			{ onData: () => consumer.count(), flow: consumer.flow, signal: controller.signal },
		);
		await new Promise((resolve) => setTimeout(resolve, 300));
		controller.abort();
		await expect(exec).rejects.toThrow("aborted");
	});
});

describe("user bash output that outruns the disk", () => {
	it("keeps the display tail and notes that the full output file is incomplete", async () => {
		const result = await executeBashWithOperations("flood", process.cwd(), {
			exec: async (_command, _cwd, { onData }) => {
				for (let index = 0; index < 20; index++) onData(Buffer.alloc(MB, "d"));
				return { exitCode: 0 };
			},
		});
		if (result.fullOutputPath) files.push(result.fullOutputPath);
		expect(result.truncated).toBe(true);
		expect(result.output).toMatch(
			/\[The full output file is incomplete: \d+\.\dMB arrived faster than it could be saved\]$/,
		);
		// The file is complete as far as it goes, and readable once the result is returned.
		expect(statSync(result.fullOutputPath!).size).toBeGreaterThan(0);
	});
});
