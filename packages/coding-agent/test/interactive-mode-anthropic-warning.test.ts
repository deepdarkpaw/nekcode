import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { AnthropicSubscriptionNotice } from "../src/modes/shared/notices.ts";

function createSettingsManager(warnings: { anthropicExtraUsage?: boolean } = {}) {
	return {
		getWarnings: vi.fn().mockReturnValue(warnings),
	};
}

function createModelRuntime(credential: { type: "oauth" } | undefined, apiKey?: string) {
	return {
		checkAuth: vi.fn().mockResolvedValue(credential),
		getAuth: vi.fn().mockResolvedValue(apiKey ? { auth: { apiKey } } : undefined),
	};
}

/** A notice over a fake session; `showWarning` records the warnings. */
function createNotice(
	settingsManager: ReturnType<typeof createSettingsManager>,
	modelRuntime: ReturnType<typeof createModelRuntime>,
) {
	const showWarning = vi.fn();
	const notice = new AnthropicSubscriptionNotice({
		session: () => ({ settingsManager, modelRuntime }) as unknown as AgentSession,
		showWarning,
	});
	return { notice, showWarning };
}

describe("AnthropicSubscriptionNotice", () => {
	test("warns once when Anthropic subscription auth is detected", async () => {
		const modelRuntime = createModelRuntime(undefined, "sk-ant-oat01-test");
		const fakeThis = createNotice(createSettingsManager(), modelRuntime);

		await fakeThis.notice.maybeWarn({ provider: "anthropic" } as Model<Api>);
		await fakeThis.notice.maybeWarn({ provider: "anthropic" } as Model<Api>);

		expect(fakeThis.showWarning).toHaveBeenCalledTimes(1);
		expect(modelRuntime.getAuth).toHaveBeenCalledTimes(1);
	});

	test("warns when Anthropic OAuth is stored even if token refresh lookup would fail", async () => {
		const modelRuntime = createModelRuntime({ type: "oauth" });
		const fakeThis = createNotice(createSettingsManager(), modelRuntime);

		await fakeThis.notice.maybeWarn({ provider: "anthropic" } as Model<Api>);

		expect(fakeThis.showWarning).toHaveBeenCalledTimes(1);
		expect(modelRuntime.getAuth).not.toHaveBeenCalled();
	});

	test("does not warn for non-Anthropic models", async () => {
		const modelRuntime = createModelRuntime(undefined);
		const fakeThis = createNotice(createSettingsManager(), modelRuntime);

		await fakeThis.notice.maybeWarn({ provider: "openai" } as Model<Api>);

		expect(fakeThis.showWarning).not.toHaveBeenCalled();
		expect(modelRuntime.getAuth).not.toHaveBeenCalled();
	});

	test("does not warn when Anthropic extra usage warning is disabled", async () => {
		const modelRuntime = createModelRuntime(undefined);
		const fakeThis = createNotice(createSettingsManager({ anthropicExtraUsage: false }), modelRuntime);

		await fakeThis.notice.maybeWarn({ provider: "anthropic" } as Model<Api>);

		expect(fakeThis.showWarning).not.toHaveBeenCalled();
		expect(modelRuntime.checkAuth).not.toHaveBeenCalled();
		expect(modelRuntime.getAuth).not.toHaveBeenCalled();
	});
});
