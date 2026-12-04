/** RPC mode runs a bounded number of requests at once, and an abort never waits behind them. */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import {
	MAX_RUNNING_RPC_REQUESTS,
	MAX_WAITING_RPC_REQUESTS,
	RPC_REQUESTS_BUSY_MESSAGE,
} from "../src/modes/rpc/request-scheduler.ts";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

const rpcIo = vi.hoisted(() => ({
	outputLines: [] as string[],
	lineHandler: undefined as ((line: string) => void) | undefined,
}));

vi.mock("../src/core/output-guard.js", () => ({
	flushRawStdout: vi.fn(async () => {}),
	takeOverStdout: vi.fn(),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: (line: string) => {
		rpcIo.outputLines.push(line);
	},
}));

vi.mock("../src/modes/interactive/theme/theme.js", () => ({ theme: {} }));

vi.mock("../src/modes/rpc/jsonl.js", () => ({
	attachJsonlLineReader: vi.fn((_stream: NodeJS.ReadableStream, onLine: (line: string) => void) => {
		rpcIo.lineHandler = onLine;
		return () => {};
	}),
	serializeJsonLine: (value: unknown) => `${JSON.stringify(value)}\n`,
}));

function responses(): Array<{ id?: string; command: string; success: boolean; error?: string }> {
	return rpcIo.outputLines
		.flatMap((line) => line.split("\n"))
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line))
		.filter((record) => record.type === "response");
}

describe("RPC request scheduling", () => {
	const cleanups: Array<() => Promise<void>> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) await cleanup();
	});

	it("runs a bounded number of requests, starts waiting ones in order, and lets abort through", async () => {
		const tempDir = join(tmpdir(), `nek-rpc-scheduling-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		let running = 0;
		let maxRunning = 0;
		const started: number[] = [];
		const releases: Array<() => void> = [];
		const model = getModel("anthropic", "claude-haiku-4-5")!;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: "Test", tools: [] },
			streamFn: () => {
				throw new Error("No model calls in this test");
			},
		});
		const modelRegistry = await createInMemoryModelRegistry(AuthStorage.create(join(tempDir, "auth.json")));
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settingsManager: SettingsManager.create(tempDir, tempDir),
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader({
				extensionsResult: await createTestExtensionsResult([
					(pi) => {
						pi.registerRpcHandler("test.block", async (params) => {
							started.push((params as { n: number }).n);
							running++;
							maxRunning = Math.max(maxRunning, running);
							await new Promise<void>((resolve) => releases.push(resolve));
							running--;
							return {};
						});
					},
				]),
			}),
		});
		const abort = vi.spyOn(session, "abort");
		const runtimeHost = {
			session,
			newSession: vi.fn(async () => ({ cancelled: true })),
			switchSession: vi.fn(async () => ({ cancelled: true })),
			fork: vi.fn(async () => ({ cancelled: true, selectedText: "" })),
			dispose: vi.fn(async () => {}),
			setRebindSession: vi.fn(),
		} as unknown as AgentSessionRuntime;
		cleanups.push(async () => {
			for (const release of releases) release();
			await session.dispose();
			if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		});
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
		void runRpcMode(runtimeHost);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
		const send = (record: object) => rpcIo.lineHandler!(JSON.stringify(record));

		const total = MAX_RUNNING_RPC_REQUESTS + 4;
		for (let n = 0; n < total; n++) {
			send({ id: `block-${n}`, type: "extension_call", method: "test.block", params: { n } });
		}
		send({ id: "state", type: "get_state" });
		send({ id: "abort", type: "abort" });
		await vi.waitFor(() => expect(responses().some((response) => response.id === "abort")).toBe(true));
		expect(abort).toHaveBeenCalled();
		expect(started).toEqual(Array.from({ length: MAX_RUNNING_RPC_REQUESTS }, (_, n) => n));
		expect(responses().map((response) => response.id)).toEqual(["abort"]);

		// Each finished request starts the next waiting one, in arrival order; get_state waits its turn.
		for (let finished = 0; finished < total; finished++) {
			releases[finished]();
			await vi.waitFor(() => expect(started.length).toBe(Math.min(total, MAX_RUNNING_RPC_REQUESTS + finished + 1)));
		}
		await vi.waitFor(() => expect(responses()).toHaveLength(total + 2));
		expect(started).toEqual(Array.from({ length: total }, (_, n) => n));
		expect(maxRunning).toBe(MAX_RUNNING_RPC_REQUESTS);
		// get_state waited behind the four requests that arrived before it: it answered after the fifth slot freed.
		const order = responses().map((response) => response.id);
		expect(order.indexOf("state")).toBeGreaterThan(order.indexOf("block-4"));
		expect(responses().every((response) => response.success)).toBe(true);
	});

	it("refuses requests beyond the waiting limit with a busy error", async () => {
		const tempDir = join(tmpdir(), `nek-rpc-busy-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		const releases: Array<() => void> = [];
		const model = getModel("anthropic", "claude-haiku-4-5")!;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: "Test", tools: [] },
			streamFn: () => {
				throw new Error("No model calls in this test");
			},
		});
		const modelRegistry = await createInMemoryModelRegistry(AuthStorage.create(join(tempDir, "auth.json")));
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settingsManager: SettingsManager.create(tempDir, tempDir),
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader({
				extensionsResult: await createTestExtensionsResult([
					(pi) => {
						pi.registerRpcHandler("test.block", () => new Promise((resolve) => releases.push(() => resolve({}))));
					},
				]),
			}),
		});
		const runtimeHost = {
			session,
			dispose: vi.fn(async () => {}),
			setRebindSession: vi.fn(),
		} as unknown as AgentSessionRuntime;
		cleanups.push(async () => {
			for (const release of releases) release();
			await session.dispose();
			if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		});
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
		void runRpcMode(runtimeHost);
		await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

		const accepted = MAX_RUNNING_RPC_REQUESTS + MAX_WAITING_RPC_REQUESTS;
		for (let n = 0; n <= accepted; n++) {
			rpcIo.lineHandler!(JSON.stringify({ id: `block-${n}`, type: "extension_call", method: "test.block" }));
		}
		expect(responses()).toEqual([
			expect.objectContaining({
				id: `block-${accepted}`,
				command: "extension_call",
				success: false,
				error: RPC_REQUESTS_BUSY_MESSAGE,
			}),
		]);
	});
});
