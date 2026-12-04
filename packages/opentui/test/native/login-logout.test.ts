/**
 * Characterization of OpenTUI's /login and /logout with a fake model runtime and fake dialogs (no
 * OAuth, no network). Locks the current flow before the commands are shared with the built-in TUI.
 */
import { describe, expect, mock, test } from "bun:test";
import { loginCommand } from "../../src/commands/login.ts";
import { logoutCommand } from "../../src/commands/logout.ts";
import type { ModeContext } from "../../src/mode/mode-context.ts";

const providers = [
	{ id: "acme", name: "Acme", auth: { oauth: { loginLabel: "Sign in with Acme" }, apiKey: {} } },
	{ id: "beta", name: "Beta", auth: { apiKey: {} } },
];

type SelectOptions = { title: string; items: Array<{ value: unknown; label: string }> };

function fakeContext(runtime: Record<string, unknown> = {}, answers: { select?: number; input?: string } = {}) {
	const selects: SelectOptions[] = [];
	const modelRuntime = {
		getProviders: () => providers,
		getProviderAuthStatus: (id: string) =>
			id === "acme" ? { configured: true, source: "auth.json", label: "stored" } : { configured: false },
		isUsingOAuth: (id: string) => id === "acme",
		getProvider: (id: string) => providers.find((provider) => provider.id === id),
		login: mock(async () => {}),
		logout: mock(async () => {}),
		listCredentials: mock(async () => [{ providerId: "acme", type: "oauth" as const }]),
		refresh: mock(async () => ({ aborted: false, errors: new Map() })),
		getAvailableSnapshot: () => [],
		...runtime,
	};
	const ctx = {
		session: { modelRuntime, model: { provider: "acme", id: "acme-1" } },
		dialogs: {
			select: mock(async (options: SelectOptions) => {
				selects.push(options);
				return answers.select === undefined ? undefined : options.items[answers.select]?.value;
			}),
			input: mock(async () => answers.input),
		},
		pushEscapeHandler: mock(() => () => {}),
		showStatus: mock(() => {}),
		showError: mock(() => {}),
		refreshChrome: mock(() => {}),
	};
	return { ctx: ctx as unknown as ModeContext, raw: ctx, modelRuntime, selects };
}

const invocation = (name: string, args?: string) => ({ name, args, text: args ? `/${name} ${args}` : `/${name}` });

describe("OpenTUI /login (characterization)", () => {
	test("without a provider lists every login method in one filtered selector", async () => {
		const { ctx, selects } = fakeContext();
		await loginCommand.run(ctx, invocation("login"));
		expect(selects).toHaveLength(1);
		expect(selects[0]!.title).toBe("Select provider to configure");
		expect(selects[0]!.items.map((item) => item.label)).toEqual([
			"Acme [subscription] · configured",
			"Acme [API key] · configured",
			"Beta [API key]",
		]);
	});

	test("with a provider that has one method logs in at once and reports it", async () => {
		const { ctx, raw, modelRuntime } = fakeContext();
		await loginCommand.run(ctx, invocation("login", "beta"));
		expect(modelRuntime.login).toHaveBeenCalledTimes(1);
		expect((modelRuntime.login.mock.calls[0] as unknown[])[0]).toBe("beta");
		expect((modelRuntime.login.mock.calls[0] as unknown[])[1]).toBe("api_key");
		expect(raw.showStatus).toHaveBeenCalledWith("Saved API key for Beta");
		expect(modelRuntime.refresh).toHaveBeenCalledTimes(1);
		expect(raw.refreshChrome).toHaveBeenCalledTimes(1);
	});

	test("prompts go through input dialogs; a cancelled prompt is silent", async () => {
		const { ctx, raw } = fakeContext({
			login: mock(async (_id: string, _type: string, options: { prompt(request: unknown): Promise<string> }) => {
				await options.prompt({ type: "text", message: "API key" });
			}),
		});
		await loginCommand.run(ctx, invocation("login", "beta"));
		expect(raw.dialogs.input).toHaveBeenCalledTimes(1);
		expect(raw.showError).not.toHaveBeenCalled();
		expect(raw.showStatus).not.toHaveBeenCalled();
	});

	test("reports a failed login", async () => {
		const { ctx, raw } = fakeContext({
			login: mock(async () => {
				throw new Error("denied");
			}),
		});
		await loginCommand.run(ctx, invocation("login", "beta"));
		expect(raw.showError).toHaveBeenCalledWith("Failed to login to Beta: denied");
	});

	test("with no providers says so", async () => {
		const { ctx, raw } = fakeContext({ getProviders: () => [] });
		await loginCommand.run(ctx, invocation("login"));
		expect(raw.showStatus).toHaveBeenCalledWith("No login providers available.");
	});
});

describe("OpenTUI /logout (characterization)", () => {
	test("lists stored credentials and logs out of the selected provider", async () => {
		const { ctx, raw, modelRuntime, selects } = fakeContext({}, { select: 0 });
		await logoutCommand.run(ctx, invocation("logout"));
		expect(selects[0]!.title).toBe("Select provider to logout");
		expect(selects[0]!.items.map((item) => item.label)).toEqual(["Acme [subscription] · configured"]);
		expect((modelRuntime.logout.mock.calls[0] as unknown[])[0]).toBe("acme");
		expect(raw.showStatus).toHaveBeenCalledWith("Logged out of Acme");
	});

	test("opens an empty selector when no credentials are stored", async () => {
		const { ctx, raw, selects } = fakeContext({ listCredentials: mock(async () => []) });
		await logoutCommand.run(ctx, invocation("logout"));
		expect(selects[0]!.items).toEqual([]);
		expect(raw.showStatus).not.toHaveBeenCalled();
	});

	test("reports unreadable credentials and failed logouts", async () => {
		const unreadable = fakeContext({
			listCredentials: mock(async () => {
				throw new Error("locked");
			}),
		});
		await logoutCommand.run(unreadable.ctx, invocation("logout"));
		expect(unreadable.raw.showError).toHaveBeenCalledWith("Could not read stored credentials: locked");

		const failing = fakeContext(
			{
				logout: mock(async () => {
					throw new Error("denied");
				}),
			},
			{ select: 0 },
		);
		await logoutCommand.run(failing.ctx, invocation("logout"));
		expect(failing.raw.showError).toHaveBeenCalledWith("Logout failed: denied");
	});
});
