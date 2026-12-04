import { beforeAll, describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent/core/session-manager";
import { initTheme } from "@earendil-works/pi-coding-agent/modes/interactive/theme/theme";
import type { CommandContext } from "@earendil-works/pi-coding-agent/modes/shared/commands/context";
import { sessionCommand } from "@earendil-works/pi-coding-agent/modes/shared/commands/info";
import type { Component } from "@earendil-works/pi-tui";

beforeAll(() => initTheme("dark", false));

function entries(count: number): SessionEntry[] {
	return Array.from({ length: count }, (_, index) => ({
		type: "message",
		id: String(index),
		parentId: null,
		timestamp: "2026-11-03T00:00:00.000Z",
		message: {
			...fauxAssistantMessage("done"),
			provider: "faux",
			model: `model-${index}`,
			usage: {
				input: 10,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 12,
				cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
			},
		},
	}));
}

// /session is shared with the built-in TUI, which lists per-model costs only when there is more than one group.
describe("/session cost groups", () => {
	for (const count of [1, 2])
		test(`lists every cost group when there are several (${count})`, async () => {
			const chat: Component[] = [];
			const ctx = {
				session: {
					getSessionStats: () => ({
						sessionId: "test",
						totalMessages: count,
						userMessages: 0,
						assistantMessages: count,
						toolCalls: 0,
						toolResults: 0,
						tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, total: 12 },
						cost: 2 * count,
					}),
					modelRuntime: { getModel: () => undefined },
				},
				settingsManager: { getCacheWarmingMode: () => "off" },
				chat: { addChild: (component: Component) => chat.push(component) },
				requestRender: () => {},
			} as unknown as CommandContext;
			Object.assign(ctx.session, {
				sessionManager: { getSessionName: () => undefined, getEntries: () => entries(count) },
			});
			await sessionCommand.run(ctx, { args: undefined, text: "/session" });
			const text = stripVTControlCharacters(chat.flatMap((component) => component.render(120)).join(" "));
			expect(text).toContain(`Total: $${(2 * count).toFixed(3)}`);
			for (let index = 0; index < count; index++) {
				if (count > 1) expect(text).toContain(`faux/model-${index}: $2.000`);
				else expect(text).not.toContain("faux/model-0:");
			}
		});
});
