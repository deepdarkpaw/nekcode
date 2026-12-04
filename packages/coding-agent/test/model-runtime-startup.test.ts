import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { createAgentSessionServices } from "../src/core/agent-session-services.ts";
import { ModelConfig } from "../src/core/model-config.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

it("loads models.json and rebuilds the provider catalog once including queued extension registrations", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "nek-runtime-startup-"));
	const loads = vi.spyOn(ModelConfig, "load");
	const rebuilds = vi.spyOn(ModelRuntime.prototype as unknown as { rebuildProviders(): void }, "rebuildProviders");
	const faux = fauxProvider();
	const model = faux.provider.getModels()[0]!;
	try {
		const { modelRuntime, diagnostics } = await createAgentSessionServices({
			cwd,
			agentDir: cwd,
			settingsManager: SettingsManager.inMemory(),
			resourceLoaderOptions: {
				noExtensions: true,
				extensionFactories: [
					(pi) => {
						pi.registerProvider("test-configured", {
							baseUrl: model.baseUrl,
							apiKey: "test",
							api: model.api,
							models: [model],
						});
						pi.registerProvider(faux.provider);
					},
				],
			},
		});
		expect(diagnostics).toEqual([]);
		expect([loads.mock.calls.length, rebuilds.mock.calls.length]).toEqual([1, 1]);
		expect(modelRuntime.getModel("test-configured", model.id)).toBeDefined();
		expect(modelRuntime.hasConfiguredAuth("test-configured")).toBe(true);
		expect(modelRuntime.getModel(faux.provider.id, model.id)).toBeDefined();
	} finally {
		vi.restoreAllMocks();
		rmSync(cwd, { recursive: true, force: true });
	}
});
