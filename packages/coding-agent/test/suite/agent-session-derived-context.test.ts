import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../../src/core/agent-session.ts";
import { estimateProjectedContextTokens } from "../../src/core/compaction/compaction.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

async function harnessWith(factories: ((pi: ExtensionAPI) => void)[] = []): Promise<Harness> {
	const harness = await createHarness({ extensionFactories: factories });
	harnesses.push(harness);
	await harness.session.bindExtensions({ mode: "print" });
	return harness;
}

describe("derived session context", () => {
	it("estimates the projected messages once when no usage can be trusted", () => {
		const session = SessionManager.inMemory("/work/project");
		let reads = 0;
		const message = {
			role: "user",
			timestamp: 1,
			get content() {
				reads++;
				return "estimate me once";
			},
		} as unknown as AgentMessage;
		session.appendMessage(message as never);
		const projection = session.buildSessionProjection();
		reads = 0;
		const estimate = estimateProjectedContextTokens(projection, session.getBranch());
		expect(estimate.lastUsageIndex).toBeNull();
		expect(estimate.tokens).toBeGreaterThan(0);
		expect(reads).toBe(1);
	});

	it("reuses context usage until the session tree changes", async () => {
		const harness = await harnessWith();
		harness.setResponses([fauxAssistantMessage("first answer")]);
		await harness.session.prompt("first question");
		const project = vi.spyOn(harness.sessionManager, "buildSessionProjection");

		const first = harness.session.getContextUsage();
		const second = harness.session.getContextUsage();
		expect(project).toHaveBeenCalledTimes(1);
		expect(second).toEqual(first);
		expect(second).not.toBe(first);

		harness.sessionManager.appendCustomMessageEntry("note", "x".repeat(4000), true);
		const third = harness.session.getContextUsage();
		expect(project).toHaveBeenCalledTimes(2);
		expect(third?.tokens).not.toBe(first?.tokens);
	});

	it("previews no boundary context for a turn nobody listens to", async () => {
		const harness = await harnessWith();
		const preview = vi.spyOn(
			AgentSession.prototype as unknown as { _boundaryContext: () => unknown },
			"_boundaryContext",
		);
		harness.setResponses([fauxAssistantMessage("answer")]);
		await harness.session.prompt("question");
		await harness.session.waitForIdle();
		expect(preview).not.toHaveBeenCalled();
	});

	it("still previews and applies turn_end handlers", async () => {
		let turns = 0;
		const harness = await harnessWith([
			(pi) => {
				pi.on("turn_end", () => {
					turns++;
				});
			},
		]);
		const preview = vi.spyOn(
			AgentSession.prototype as unknown as { _boundaryContext: () => unknown },
			"_boundaryContext",
		);
		harness.setResponses([fauxAssistantMessage("answer")]);
		await harness.session.prompt("question");
		await harness.session.waitForIdle();
		expect(turns).toBe(1);
		expect(preview).toHaveBeenCalled();
	});

	it("installs an unchanged tool loadout only once across prompts", async () => {
		const harness = await harnessWith();
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		let installs = 0;
		const off = harness.sessionManager.durableStore().host.registry.subscribe(() => installs++);
		await harness.session.prompt("second");
		off();
		expect(installs).toBe(0);
	});

	it("dispatches no context and copies no messages without listeners", async () => {
		const harness = await harnessWith();
		const runner = harness.session.extensionRunner;
		const createContext = vi.spyOn(runner, "createContext");
		const messages: AgentMessage[] = [{ role: "user", content: "hello", timestamp: 1 }];
		expect(await runner.emitContext(messages)).toBe(messages);
		expect(await runner.emit({ type: "agent_start" })).toBeUndefined();
		expect(createContext).not.toHaveBeenCalled();
	});
});
