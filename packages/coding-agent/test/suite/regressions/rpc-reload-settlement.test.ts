import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReloadScheduler } from "../../../src/modes/rpc/gui/config.ts";
import { createGuiContext } from "../../../src/modes/rpc/gui/context.ts";
import { createHarness, getAssistantTexts, getUserTexts, type Harness } from "../harness.ts";

describe("RPC reload during settlement", () => {
	let harness: Harness;
	afterEach(async () => {
		vi.restoreAllMocks();
		await harness.session.dispose();
		harness.cleanup();
	});

	function scheduler() {
		const { session, tempDir, settingsManager } = harness;
		const ctx = createGuiContext({
			mode: "session",
			cwd: tempDir,
			agentDir: tempDir,
			session,
			settingsManager,
			modelRuntime: session.modelRuntime,
			emit: () => {},
		});
		return createReloadScheduler(
			() => ctx,
			() => session.isStreaming || session.isCompacting,
		);
	}

	it.each(["command", "before_agent_start", "agent_settled"] as const)(
		"keeps a reload requested during %s behind the extension's next prompt",
		async (phase) => {
			const paused = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const errors: string[] = [];
			const order: string[] = [];
			harness = await createHarness({
				responses: [fauxAssistantMessage("plan"), fauxAssistantMessage("implemented")],
				extensionFactories: [
					(pi) => {
						const pause = async () => {
							paused.resolve();
							await resume.promise;
						};
						pi.registerCommand("plan", {
							handler: async (args) => {
								await pause();
								await harness.session.waitForIdle();
								pi.sendUserMessage(args);
							},
						});
						if (phase === "before_agent_start") pi.on("before_agent_start", pause);
						pi.on("agent_settled", async () => {
							order.push("settled");
							if (order.length !== 1) return;
							if (phase === "agent_settled") await pause();
							pi.sendUserMessage("implement");
						});
						pi.on("session_shutdown", () => {
							order.push("reload");
						});
					},
				],
			});
			const { session } = harness;
			await session.bindExtensions({ mode: "rpc", onError: ({ error }) => errors.push(error) });
			const reload = scheduler();
			const refresh = vi.spyOn(session.modelRuntime, "refresh");
			const prompt = session.prompt(phase === "command" ? "/plan design" : "design");
			await paused.promise;
			try {
				if (phase !== "command") await expect(session.reload()).rejects.toThrow("current response to finish");
				expect(await reload()).toMatchObject({ deferred: true });
				expect(await reload()).toMatchObject({ deferred: true });
				expect(order).not.toContain("reload");
			} finally {
				resume.resolve();
			}
			await prompt;
			await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
			expect(errors).toEqual([]);
			expect(getUserTexts(harness)).toEqual(["design", "implement"]);
			expect(getAssistantTexts(harness)).toEqual(["plan", "implemented"]);
			expect(order).toEqual(["settled", "settled", "reload"]);
		},
	);

	it.each([false, true])(
		"lets a deferred command finish without needing another turn (runAfterSettlement: %s)",
		async (runAfterSettlement) => {
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const order: string[] = [];
			harness = await createHarness({
				responses: [fauxAssistantMessage("done")],
				extensionFactories: [
					(pi) => {
						pi.registerCommand("finish", {
							runAfterSettlement,
							handler: async () => {
								started.resolve();
								await release.promise;
								if (runAfterSettlement) await harness.session.waitForIdle();
								order.push("command");
							},
						});
						pi.on("agent_settled", () => pi.sendUserMessage("/finish", { expandPromptTemplates: true }));
						pi.on("session_shutdown", () => {
							order.push("reload");
						});
					},
				],
			});
			const reload = scheduler();
			const prompt = harness.session.prompt("go");
			await started.promise;
			try {
				expect(await reload()).toMatchObject({ deferred: true });
				expect(order).toEqual([]);
			} finally {
				release.resolve();
			}
			await prompt;
			await vi.waitFor(() => expect(order).toEqual(["command", "reload"]));
		},
	);
});
