import { sep } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import type { ReadonlyFooterDataProvider } from "../src/core/footer-data-provider.ts";
import {
	CONTEXT_BAR_MIN_FOOTER_WIDTH,
	FooterComponent,
	formatContextUsage,
	formatCwdForFooter,
	renderProgressBar,
} from "../src/modes/interactive/components/footer.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

type AssistantUsage = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: { total: number };
};

function createSession(options: {
	sessionName: string;
	modelId?: string;
	provider?: string;
	reasoning?: boolean;
	thinkingLevel?: string;
	fastMode?: boolean;
	usage?: AssistantUsage;
	branchUsage?: AssistantUsage;
	compactionUsage?: AssistantUsage;
	toolUsage?: AssistantUsage;
	usingSubscription?: boolean;
}): AgentSession {
	const usage = options.usage;
	const entries: Array<Record<string, unknown>> = [];

	if (usage !== undefined) {
		entries.push({
			type: "message",
			message: {
				role: "assistant",
				usage,
			},
		});
	}

	if (options.branchUsage !== undefined) {
		entries.push({
			type: "branch_summary",
			usage: options.branchUsage,
		});
	}

	if (options.compactionUsage !== undefined) {
		entries.push({
			type: "compaction",
			usage: options.compactionUsage,
		});
	}

	if (options.toolUsage !== undefined) {
		entries.push({
			type: "message",
			message: {
				role: "toolResult",
				usage: options.toolUsage,
			},
		});
	}

	const session = {
		fastMode: options.fastMode,
		state: {
			model: {
				id: options.modelId ?? "test-model",
				provider: options.provider ?? "test",
				contextWindow: 200_000,
				reasoning: options.reasoning ?? false,
			},
			thinkingLevel: options.thinkingLevel ?? "off",
		},
		get model() {
			return this.state.model;
		},
		sessionManager: {
			getEntries: () => entries,
			getEntryCount: () => entries.length,
			getSessionId: () => "test-session",
			getLeafId: () => null,
			getSessionName: () => options.sessionName,
			getCwd: () => "/tmp/project",
		},
		getContextUsage: () => ({ contextWindow: 200_000, percent: 12.3 }),
		modelRuntime: {
			isUsingSubscription: () => options.usingSubscription ?? false,
		},
	};

	return session as unknown as AgentSession;
}

function createFooterData(providerCount: number): ReadonlyFooterDataProvider {
	const provider = {
		getGitBranch: () => "main",
		getExtensionStatuses: () => new Map<string, string>(),
		getAvailableProviderCount: () => providerCount,
		onBranchChange: (callback: () => void) => {
			void callback;
			return () => {};
		},
	};

	return provider;
}

describe("formatCwdForFooter", () => {
	it("does not abbreviate sibling paths that share the home prefix", () => {
		expect(formatCwdForFooter("/home/user2", "/home/user")).toBe("/home/user2");
	});

	it("abbreviates the home directory and descendants", () => {
		expect(formatCwdForFooter("/home/user", "/home/user")).toBe("~");
		expect(formatCwdForFooter("/home/user/project", "/home/user")).toBe(`~${sep}project`);
	});
});

describe("FooterComponent width handling", () => {
	beforeAll(() => {
		initTheme(undefined, false);
	});

	it("shows the Fast preference alongside thinking without overflowing narrow terminals", () => {
		const session = createSession({
			sessionName: "",
			modelId: "gpt-5.5",
			reasoning: true,
			thinkingLevel: "high",
			fastMode: true,
		});
		const footer = new FooterComponent(session, createFooterData(2));
		expect(stripAnsi(footer.render(120)[1])).toContain("⚡ Fast • gpt-5.5 • high");
		for (const width of [18, 25, 32, 40, 80])
			expect(visibleWidth(footer.render(width)[1])).toBeLessThanOrEqual(width);
		footer.setSession(createSession({ sessionName: "" }));
		expect(stripAnsi(footer.render(120)[1])).not.toContain("Fast");
	});

	it("keeps all lines within width for wide session names", () => {
		const width = 93;
		const session = createSession({ sessionName: "한글".repeat(30) });
		const footer = new FooterComponent(session, createFooterData(1));

		const lines = footer.render(width);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it("keeps stats line within width for wide model and provider names", () => {
		const width = 60;
		const session = createSession({
			sessionName: "",
			modelId: "模".repeat(30),
			provider: "공급자",
			reasoning: true,
			thinkingLevel: "high",
			usage: {
				input: 12_345,
				output: 6_789,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 1.234 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(2));

		const lines = footer.render(width);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it("includes summary and tool result usage in the total cost", () => {
		const session = createSession({
			sessionName: "",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.5 },
			},
			branchUsage: {
				input: 20,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.25 },
			},
			compactionUsage: {
				input: 5,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.125 },
			},
			toolUsage: {
				input: 15,
				output: 3,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.375 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));

		const statsLine = stripAnsi(footer.render(120)[1]);
		expect(statsLine).toContain("$1.250");
	});

	it("updates cached usage totals after an entry is appended", () => {
		const usage = { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } };
		const session = createSession({ sessionName: "", usage });
		const footer = new FooterComponent(session, createFooterData(1));
		expect(stripAnsi(footer.render(120)[1])).toContain("$0.500");

		session.sessionManager.getEntries().push({ type: "message", message: { role: "assistant", usage } } as never);
		expect(stripAnsi(footer.render(120)[1])).toContain("$1.000");
	});

	it("reuses session scans across unchanged frames, widths, and theme invalidation", () => {
		const session = createSession({ sessionName: "" });
		const entries = vi.spyOn(session.sessionManager, "getEntries");
		const context = vi.spyOn(session, "getContextUsage");
		const footer = new FooterComponent(session, createFooterData(1));

		footer.render(120);
		footer.render(120);
		footer.invalidate();
		footer.render(80);

		expect(entries).toHaveBeenCalledTimes(1);
		expect(context).toHaveBeenCalledTimes(1);
	});

	it.each(["leaf", "session", "model"] as const)("refreshes cached context when the %s changes", (change) => {
		const session = createSession({ sessionName: "" });
		const context = vi.spyOn(session, "getContextUsage");
		const footer = new FooterComponent(session, createFooterData(1));
		expect(stripAnsi(footer.render(120)[1])).toContain("12.3%");

		context.mockReturnValue({ tokens: 100_000, contextWindow: 200_000, percent: 50 });
		if (change === "leaf") vi.spyOn(session.sessionManager, "getLeafId").mockReturnValue("new-leaf");
		if (change === "session") vi.spyOn(session.sessionManager, "getSessionId").mockReturnValue("new-session");
		if (change === "model") session.state.model = { ...session.state.model! };

		expect(stripAnsi(footer.render(120)[1])).toContain("50.0%");
		expect(context).toHaveBeenCalledTimes(2);
	});

	it("refreshes cached totals when the bound session changes", () => {
		const session = createSession({ sessionName: "" });
		const footer = new FooterComponent(session, createFooterData(1));
		footer.render(120);
		footer.setSession(
			createSession({
				sessionName: "",
				usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
			}),
		);
		expect(stripAnsi(footer.render(120)[1])).toContain("$0.500");
	});

	it("shows the latest cache hit rate when cache usage is present", () => {
		const session = createSession({
			sessionName: "",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 50,
				cacheWrite: 50,
				cost: { total: 0.001 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));

		const statsLine = stripAnsi(footer.render(120)[1]);
		expect(statsLine).toContain("CH25.0%");
	});

	it("marks Kimi Coding costs as subscription estimates", () => {
		const session = createSession({
			sessionName: "",
			provider: "kimi-coding",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 1.234 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));

		expect(stripAnsi(footer.render(120)[1])).toContain("$1.234 (sub)");
	});

	it("marks explicitly identified subscription auth", () => {
		const session = createSession({ sessionName: "", provider: "anthropic", usingSubscription: true });
		const footer = new FooterComponent(session, createFooterData(1));

		expect(stripAnsi(footer.render(120)[1])).toContain("$0.000 (sub)");
	});

	it("does not mark generic OAuth sign-in as a subscription", () => {
		const session = createSession({
			sessionName: "",
			provider: "openrouter",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 1.234 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));
		const stats = stripAnsi(footer.render(120)[1]);

		expect(stats).toContain("$1.234");
		expect(stats).not.toContain("(sub)");
	});
});

describe("context usage bar", () => {
	beforeAll(() => {
		initTheme(undefined, false);
	});

	it("draws Claude Code's eighth-block progress bar", () => {
		expect(renderProgressBar(0, 10)).toBe(" ".repeat(10));
		expect(renderProgressBar(0.45, 10)).toBe("████▌     ");
		expect(renderProgressBar(0.123, 10)).toBe("█▎        ");
		expect(renderProgressBar(1, 10)).toBe("█".repeat(10));
		expect(renderProgressBar(1.5, 10)).toBe("█".repeat(10));
		expect(renderProgressBar(-1, 10)).toBe(" ".repeat(10));
		for (const ratio of [0, 0.01, 0.33, 0.5, 0.99, 1]) expect(renderProgressBar(ratio, 10)).toHaveLength(10);
	});

	it("shows the bar, percent, and tokens on wide footers and text only on narrow ones", () => {
		const session = createSession({ sessionName: "" });
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 90_400, contextWindow: 200_000, percent: 45.2 });
		const footer = new FooterComponent(session, createFooterData(1));

		expect(stripAnsi(footer.render(120)[1])).toContain("▕████▌     ▏ 45.2% 90k/200k (auto)");
		const narrow = stripAnsi(
			new FooterComponent(session, createFooterData(1)).render(CONTEXT_BAR_MIN_FOOTER_WIDTH - 1)[1],
		);
		expect(narrow).toContain("45.2% 90k/200k");
		expect(narrow).not.toContain("▕");
	});

	it("colors the bar by usage level and keeps unknown usage as text", () => {
		const level = (percent: number) => formatContextUsage({ tokens: 1, percent }, 200_000, false, true);
		expect(level(50)).toContain(theme.getFgAnsi("accent"));
		expect(level(75)).toContain(theme.getFgAnsi("warning"));
		expect(level(95)).toContain(theme.getFgAnsi("error"));
		expect(stripAnsi(formatContextUsage({ tokens: null, percent: null }, 200_000, true, true))).toBe("?/200k (auto)");
	});
});
