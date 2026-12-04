/**
 * /login and /logout in OpenTUI (the shared built-in TUI flow) with a fake model runtime: no
 * OAuth, no network. Covers the login dialog hosted in an overlay, a select prompt stacked over
 * it, Escape in either, and returning focus to the dialog.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { AuthEvent, AuthPrompt } from "@earendil-works/pi-ai";
import { createFixture, frame, type ModeFixture, waitForFrame } from "./mode-fixture.ts";

let fixture: ModeFixture | undefined;

afterEach(async () => {
	await fixture?.cleanup();
	fixture = undefined;
});

type LoginOptions = {
	signal: AbortSignal;
	prompt(request: AuthPrompt): Promise<string>;
	notify(event: AuthEvent): void;
};

const providers = [
	{ id: "acme", name: "Acme", auth: { oauth: { name: "Acme account" } } },
	{ id: "beta", name: "Beta", auth: { apiKey: { name: "Beta key", login: true } } },
];

/** Replace the auth parts of the fixture's model runtime with fakes. */
function fakeAuth(
	f: ModeFixture,
	login: (providerId: string, method: string, options: LoginOptions) => Promise<void>,
	credentials: Array<{ providerId: string; type: "oauth" | "api_key" }> = [],
) {
	const calls = { logout: [] as string[], refresh: 0 };
	Object.assign(f.runtime.session.modelRuntime, {
		getProviders: () => providers,
		getProviderAuthStatus: () => ({ configured: false }),
		isUsingOAuth: () => false,
		getProvider: (id: string) => providers.find((provider) => provider.id === id),
		login,
		listCredentials: async () => credentials,
		logout: async (id: string) => {
			calls.logout.push(id);
		},
		refresh: async () => {
			calls.refresh++;
			return { aborted: false, errors: new Map() };
		},
	});
	return calls;
}

async function command(f: ModeFixture, text: string): Promise<void> {
	f.mode.editor.setText(text);
	f.setup.mockInput.pressEnter();
	await frame(f);
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const untilAborted = (signal: AbortSignal) =>
	new Promise<never>((_resolve, reject) => {
		signal.addEventListener("abort", () => reject(new Error("Login cancelled")), { once: true });
	});

const orgPrompt = (options: Array<{ id: string; label: string }>) =>
	({ type: "select", message: "Pick an organization", options }) as AuthPrompt;

describe("OpenTUI /login", () => {
	test("hosts the login dialog, stacks a select prompt over it and returns to the dialog", async () => {
		fixture = await createFixture({ height: 40 });
		const f = fixture;
		const finish = deferred();
		let chosen: string | undefined;
		const calls = fakeAuth(f, async (_id, _method, options) => {
			options.notify({
				type: "device_code",
				userCode: "ABCD-1234",
				verificationUri: "https://example.test/device",
			} as AuthEvent);
			chosen = await options.prompt(
				orgPrompt([
					{ id: "one", label: "Org One" },
					{ id: "two", label: "Org Two" },
				]),
			);
			await finish.promise;
		});
		await command(f, "/login acme");
		let text = await waitForFrame(f, (value) => value.includes("Pick an organization"));
		expect(f.mode.overlays.size).toBe(2);
		expect(text).toContain("Org Two");
		f.setup.mockInput.pressArrow("down");
		f.setup.mockInput.pressEnter();
		text = await waitForFrame(f, (value) => !value.includes("Pick an organization"));
		expect(chosen).toBe("two");
		expect(f.mode.overlays.size).toBe(1);
		expect(text).toContain("Login to Acme");
		expect(text).toContain("Enter code: ABCD-1234");
		finish.resolve();
		text = await waitForFrame(f, (value) => value.includes("Logged in to Acme"));
		expect(f.mode.overlays.size).toBe(0);
		expect(text).toContain("Credentials saved to");
		expect(calls.refresh).toBe(1);
	});

	test("Escape in the stacked select prompt cancels the login quietly", async () => {
		fixture = await createFixture({ height: 40 });
		const f = fixture;
		fakeAuth(f, async (_id, _method, options) => {
			await options.prompt(orgPrompt([{ id: "one", label: "Org One" }]));
		});
		await command(f, "/login acme");
		await waitForFrame(f, (value) => value.includes("Pick an organization"));
		f.setup.mockInput.pressEscape();
		const text = await waitForFrame(f, () => f.mode.overlays.size === 0);
		expect(text).not.toContain("Failed to login");
		expect(text).not.toContain("Logged in to Acme");
	});

	test("focus returns to the dialog after a stacked prompt: Escape there aborts the login", async () => {
		fixture = await createFixture({ height: 40 });
		const f = fixture;
		fakeAuth(f, async (_id, _method, options) => {
			await options.prompt(orgPrompt([{ id: "one", label: "Org One" }]));
			options.notify({ type: "progress", message: "Waiting for the browser" } as AuthEvent);
			await untilAborted(options.signal);
		});
		await command(f, "/login acme");
		await waitForFrame(f, (value) => value.includes("Pick an organization"));
		f.setup.mockInput.pressEnter();
		await waitForFrame(f, (value) => value.includes("Waiting for the browser"));
		expect(f.mode.overlays.size).toBe(1);
		f.setup.mockInput.pressEscape();
		const text = await waitForFrame(f, () => f.mode.overlays.size === 0);
		expect(text).not.toContain("Failed to login");
	});

	test("API key providers prompt inside the dialog", async () => {
		fixture = await createFixture({ height: 40 });
		const f = fixture;
		let key: string | undefined;
		let usedMethod: string | undefined;
		fakeAuth(f, async (_id, method, options) => {
			usedMethod = method;
			key = await options.prompt({ type: "text", message: "Enter your Beta key" } as AuthPrompt);
		});
		await command(f, "/login beta");
		await waitForFrame(f, (value) => value.includes("Enter your Beta key"));
		await f.setup.mockInput.typeText("sk-test");
		f.setup.mockInput.pressEnter();
		const text = await waitForFrame(f, (value) => value.includes("Saved API key for Beta"));
		expect(usedMethod).toBe("api_key");
		expect(key).toBe("sk-test");
		expect(f.mode.overlays.size).toBe(0);
		expect(text).toContain("Credentials saved to");
	});

	test("reports a failed login", async () => {
		fixture = await createFixture({ height: 40 });
		const f = fixture;
		fakeAuth(f, async () => {
			throw new Error("denied");
		});
		await command(f, "/login acme");
		await waitForFrame(f, (value) => value.includes("Failed to login to Acme: denied"));
		expect(f.mode.overlays.size).toBe(0);
	});

	test("without a provider asks for the authentication method", async () => {
		fixture = await createFixture({ height: 40 });
		const f = fixture;
		fakeAuth(f, async () => {});
		await command(f, "/login");
		const text = await waitForFrame(f, (value) => value.includes("Select authentication method:"));
		expect(text).toContain("Sign in with an account");
		expect(text).toContain("Sign in with an API key");
		f.setup.mockInput.pressEscape();
		await waitForFrame(f, () => f.mode.overlays.size === 0);
	});
});

describe("OpenTUI /logout", () => {
	test("lists stored credentials and logs out of the selected provider", async () => {
		fixture = await createFixture({ height: 40 });
		const f = fixture;
		const calls = fakeAuth(f, async () => {}, [{ providerId: "acme", type: "oauth" }]);
		await command(f, "/logout");
		await waitForFrame(f, () => f.mode.overlays.size === 1);
		f.setup.mockInput.pressEnter();
		await waitForFrame(f, (value) => value.includes("Logged out of Acme"));
		expect(calls.logout).toEqual(["acme"]);
	});

	test("explains that there is nothing to remove when no credentials are stored", async () => {
		fixture = await createFixture({ height: 40 });
		const f = fixture;
		fakeAuth(f, async () => {});
		await command(f, "/logout");
		await waitForFrame(f, (value) => value.includes("No stored credentials to remove."));
		expect(f.mode.overlays.size).toBe(0);
	});
});
