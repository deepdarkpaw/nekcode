/**
 * Characterization of the built-in TUI's /login and /logout with a fake model runtime (no OAuth,
 * no network). Locks the current flow before the commands are shared with OpenTUI.
 */
import { type Component, setKeybindings } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { getAuthPath } from "../src/config.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => {
	initTheme("dark", false);
	setKeybindings(new KeybindingsManager());
});

const providers = [
	{ id: "acme", name: "Acme", auth: { oauth: { loginLabel: "Sign in with Acme" }, apiKey: {} } },
	{ id: "beta", name: "Beta", auth: { apiKey: { login: async () => {} } } },
];

function fakeMode(runtime: Record<string, unknown> = {}) {
	const shown: Component[] = [];
	const modelRuntime = {
		getProviders: () => providers,
		getProviderAuthStatus: (id: string) =>
			id === "acme" ? { configured: true, source: "auth.json", label: "stored" } : { configured: false },
		isUsingOAuth: (id: string) => id === "acme",
		getProvider: (id: string) => providers.find((provider) => provider.id === id),
		listCredentials: vi.fn(async () => [{ providerId: "acme", type: "oauth" as const }]),
		logout: vi.fn(async () => {}),
		refresh: vi.fn(async () => ({ aborted: false, errors: new Map() })),
		getAvailableSnapshot: () => [],
		...runtime,
	};
	const mode = Object.assign(Object.create(InteractiveMode.prototype), {
		runtimeHost: { session: { modelRuntime } },
		ui: { requestRender: vi.fn() },
		showSelector: (create: (done: () => void) => { component: Component }) => {
			shown.push(create(() => {}).component);
		},
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		showError: vi.fn(),
		startProviderLogin: vi.fn(async () => {}),
		showLoginProviderSelector: vi.fn(),
		updateAvailableProviderCount: vi.fn(),
		updateEditorBorderColor: vi.fn(),
		maybeWarnAboutAnthropicSubscriptionAuth: vi.fn(async () => {}),
	});
	const render = () => stripAnsi((shown.at(-1)?.render(100) ?? []).join("\n"));
	return { mode, modelRuntime, shown, render };
}

describe("built-in TUI /login (characterization)", () => {
	it("without a provider asks for the authentication method", async () => {
		const { mode, render } = fakeMode();
		await mode.handleLoginCommand(undefined);
		const text = render();
		expect(text).toContain("Select authentication method:");
		expect(text).toContain("Sign in with an account");
		expect(text).toContain("Sign in with an API key");
	});

	it("with a provider that has both methods asks which one, using the provider's login label", async () => {
		const { mode, render } = fakeMode();
		await mode.handleLoginCommand("ACME");
		const text = render();
		expect(text).toContain("Select authentication method for Acme:");
		expect(text).toContain("Sign in with Acme");
		expect(text).toContain("Sign in with an API key");
	});

	it("with a provider that has one method starts that login at once", async () => {
		const { mode } = fakeMode();
		await mode.handleLoginCommand("Beta");
		expect(mode.startProviderLogin).toHaveBeenCalledWith(
			expect.objectContaining({ id: "beta", name: "Beta", authType: "api_key" }),
		);
	});

	it("with an unknown provider opens the provider selector filtered by the text", async () => {
		const { mode } = fakeMode();
		await mode.handleLoginCommand("zzz");
		expect(mode.showLoginProviderSelector).toHaveBeenCalledWith(undefined, "zzz");
	});

	it("reports where credentials were saved and refreshes that provider's catalog", async () => {
		const { mode, modelRuntime } = fakeMode();
		const previous = { provider: "acme", id: "acme-1", api: "acme" };
		await mode.completeProviderAuthentication("acme", "Acme", "oauth", previous);
		expect(mode.showStatus).toHaveBeenCalledWith(`Logged in to Acme. Credentials saved to ${getAuthPath()}`);
		expect(modelRuntime.refresh).toHaveBeenCalledWith(expect.objectContaining({ providers: ["acme"] }));
		expect(mode.showError).not.toHaveBeenCalled();
	});
});

describe("built-in TUI /logout (characterization)", () => {
	it("lists stored credentials and logs out of the selected provider", async () => {
		const { mode, modelRuntime, shown, render } = fakeMode();
		await mode.showOAuthSelector("logout");
		expect(render()).toContain("Acme");
		shown.at(-1)?.handleInput?.("\r");
		await vi.waitFor(() => expect(mode.showStatus).toHaveBeenCalledWith("Logged out of Acme"));
		expect(modelRuntime.logout).toHaveBeenCalledWith("acme", expect.objectContaining({ signal: expect.anything() }));
	});

	it("explains that there is nothing to remove when no credentials are stored", async () => {
		const { mode, shown } = fakeMode({ listCredentials: vi.fn(async () => []) });
		await mode.showOAuthSelector("logout");
		expect(shown).toHaveLength(0);
		expect(mode.showStatus).toHaveBeenCalledWith(
			"No stored credentials to remove. /logout only removes credentials saved by /login; environment variables and models.json config are unchanged.",
		);
	});

	it("reports unreadable credentials", async () => {
		const { mode } = fakeMode({
			listCredentials: vi.fn(async () => {
				throw new Error("locked");
			}),
		});
		await mode.showOAuthSelector("logout");
		expect(mode.showError).toHaveBeenCalledWith("Could not read stored credentials: locked");
	});

	it("names removed API keys and reports failures", async () => {
		const apiKey = fakeMode({
			listCredentials: vi.fn(async () => [{ providerId: "beta", type: "api_key" as const }]),
		});
		await apiKey.mode.showOAuthSelector("logout");
		apiKey.shown.at(-1)?.handleInput?.("\r");
		await vi.waitFor(() =>
			expect(apiKey.mode.showStatus).toHaveBeenCalledWith(
				"Removed stored API key for Beta. Environment variables and models.json config are unchanged.",
			),
		);

		const failing = fakeMode({
			logout: vi.fn(async () => {
				throw new Error("denied");
			}),
		});
		await failing.mode.showOAuthSelector("logout");
		failing.shown.at(-1)?.handleInput?.("\r");
		await vi.waitFor(() => expect(failing.mode.showError).toHaveBeenCalledWith("Logout failed: denied"));
	});
});
