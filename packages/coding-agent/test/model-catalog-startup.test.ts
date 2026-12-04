import type { ModelsRefreshResult } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { startStartupModelCatalogRefresh } from "../src/modes/shared/model-catalog-startup.ts";

function runtime(refresh: () => Promise<ModelsRefreshResult>) {
	return { refresh: vi.fn(refresh) };
}

function host() {
	return { warn: vi.fn(), refreshed: vi.fn() };
}

describe("startup model catalog refresh (shared by both frontends)", () => {
	it("skips the refresh when NEK_OFFLINE is set", () => {
		const models = runtime(async () => ({ errors: new Map() }) as unknown as ModelsRefreshResult);
		const h = host();
		expect(startStartupModelCatalogRefresh(models, h, { NEK_OFFLINE: "1" })).toBeUndefined();
		expect(models.refresh).not.toHaveBeenCalled();
	});

	it("updates the provider count without a warning after a clean refresh", async () => {
		const h = host();
		await startStartupModelCatalogRefresh(
			runtime(async () => ({ errors: new Map() }) as unknown as ModelsRefreshResult),
			h,
			{},
		);
		expect(h.warn).not.toHaveBeenCalled();
		expect(h.refreshed).toHaveBeenCalledOnce();
	});

	it("warns once with the failed providers, then updates the provider count", async () => {
		const h = host();
		const errors = new Map([
			["openrouter", new Error("503")],
			["groq", new Error("timeout")],
		]);
		await startStartupModelCatalogRefresh(
			runtime(async () => ({ errors }) as unknown as ModelsRefreshResult),
			h,
			{},
		);
		expect(h.warn).toHaveBeenCalledExactlyOnceWith("Could not refresh openrouter, groq; using cached models.");
		expect(h.refreshed).toHaveBeenCalledOnce();
	});

	it("stays silent when the refresh rejects", async () => {
		const h = host();
		await startStartupModelCatalogRefresh(
			runtime(async () => {
				throw new Error("aborted");
			}),
			h,
			{},
		);
		expect(h.warn).not.toHaveBeenCalled();
		expect(h.refreshed).not.toHaveBeenCalled();
	});
});
