/**
 * /login and /logout (shared by both frontends) with a fake model runtime: no OAuth, no network.
 * Also the built-in TUI's dialog stack behind `CommandContext.openDialog`.
 */
import type { AuthEvent, AuthPrompt } from "@earendil-works/pi-ai";
import { type Component, Container, setKeybindings } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { getAuthPath } from "../src/config.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { type ExtensionUIHost, InteractiveExtensionUI } from "../src/modes/interactive/extension-ui-host.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import {
	completeProviderAuthentication,
	loginArgumentCompletions,
	loginCommand,
	logoutCommand,
} from "../src/modes/shared/commands/auth-commands.ts";
import type { CommandContext } from "../src/modes/shared/commands/context.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => {
	initTheme("dark", false);
	setKeybindings(new KeybindingsManager());
});

const providers = [
	{ id: "acme", name: "Acme", auth: { oauth: { name: "Acme account", loginLabel: "Sign in with Acme" }, apiKey: {} } },
	{ id: "beta", name: "Beta", auth: { apiKey: { name: "Beta key", login: true } } },
	{ id: "gamma", name: "Gamma", auth: { apiKey: { name: "Gamma env" } } },
	{ id: "delta", name: "Delta", auth: { oauth: { name: "Delta account" } } },
];

type LoginOptions = {
	signal: AbortSignal;
	prompt(request: AuthPrompt): Promise<string>;
	notify(event: AuthEvent): void;
};

function fakeContext(runtime: Record<string, unknown> = {}) {
	const selectors: Component[] = [];
	const dialogs: Component[] = [];
	const modelRuntime = {
		getProviders: () => providers,
		getProviderAuthStatus: (id: string) =>
			id === "acme" ? { configured: true, source: "auth.json", label: "stored" } : { configured: false },
		isUsingOAuth: (id: string) => id === "acme",
		getProvider: (id: string) => providers.find((provider) => provider.id === id),
		login: vi.fn(async (_id: string, _method: string, _options: LoginOptions) => {}),
		listCredentials: vi.fn(async () => [{ providerId: "acme", type: "oauth" as const }]),
		logout: vi.fn(async () => {}),
		refresh: vi.fn(async () => ({ aborted: false, errors: new Map() })),
		getAvailableSnapshot: () => [],
		...runtime,
	};
	const ctx = {
		session: { modelRuntime, model: { provider: "acme", id: "acme-1", api: "acme" } },
		tui: { requestRender: vi.fn() },
		requestRender: vi.fn(),
		showSelector: (create: (done: () => void) => { component: Component }) => {
			selectors.push(create(() => {}).component);
		},
		openDialog: vi.fn((component: Component) => {
			dialogs.push(component);
			return { close: () => dialogs.splice(dialogs.indexOf(component), 1) };
		}),
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		showError: vi.fn(),
		refreshChrome: vi.fn(),
		maybeWarnAboutAnthropicSubscriptionAuth: vi.fn(async () => {}),
	};
	const render = (component = selectors.at(-1)) => stripAnsi((component?.render(100) ?? []).join("\n"));
	return { ctx, cc: ctx as unknown as CommandContext, modelRuntime, selectors, dialogs, render };
}

const run = (cc: CommandContext, command: typeof loginCommand, args?: string) =>
	command.run(cc, { args, text: args ? `/${command.name} ${args}` : `/${command.name}` });

describe("/login", () => {
	it("without a provider asks for the authentication method", async () => {
		const { cc, render } = fakeContext();
		await run(cc, loginCommand);
		const text = render();
		expect(text).toContain("Select authentication method:");
		expect(text).toContain("Sign in with an account");
		expect(text).toContain("Sign in with an API key");
	});

	it("with a provider that has both methods asks which one, using the provider's login label", async () => {
		const { cc, render } = fakeContext();
		await run(cc, loginCommand, "ACME");
		const text = render();
		expect(text).toContain("Select authentication method for Acme:");
		expect(text).toContain("Sign in with Acme");
	});

	it("with an unknown provider opens the provider list filtered by the text", async () => {
		const { cc, selectors } = fakeContext();
		await run(cc, loginCommand, "zzz");
		expect(selectors).toHaveLength(1);
	});

	it("runs an API key login in a dialog and reports where credentials were saved", async () => {
		const { ctx, cc, modelRuntime, dialogs } = fakeContext();
		modelRuntime.login.mockImplementation(async (_id, method) => {
			expect(method).toBe("api_key");
			expect(dialogs).toHaveLength(1);
		});
		await run(cc, loginCommand, "beta");
		expect(dialogs).toHaveLength(0);
		expect(ctx.showStatus).toHaveBeenCalledWith(`Saved API key for Beta. Credentials saved to ${getAuthPath()}`);
		expect(modelRuntime.refresh).toHaveBeenCalledWith(expect.objectContaining({ providers: ["beta"] }));
	});

	it("stacks a select prompt over the login dialog and closes it with the answer", async () => {
		const { cc, modelRuntime, dialogs, render } = fakeContext();
		let answer: Promise<string> | undefined;
		modelRuntime.login.mockImplementation(async (_id, _method, options) => {
			answer = options.prompt({
				type: "select",
				message: "Pick an organization",
				options: [{ id: "one", label: "Org One" }],
			} as AuthPrompt);
			expect(dialogs).toHaveLength(2);
			expect(render(dialogs[1])).toContain("Pick an organization");
			dialogs[1]?.handleInput?.("\r");
			expect(await answer).toBe("one");
			expect(dialogs).toHaveLength(1);
		});
		await run(cc, loginCommand, "delta");
		expect(answer).toBeDefined();
	});

	it("is quiet when cancelled and reports failures and credential synchronization errors", async () => {
		const cancelled = fakeContext({
			login: vi.fn(async () => {
				throw new Error("Login cancelled");
			}),
		});
		await run(cancelled.cc, loginCommand, "beta");
		expect(cancelled.ctx.showError).not.toHaveBeenCalled();

		const failing = fakeContext({
			login: vi.fn(async () => {
				throw new Error("denied");
			}),
		});
		await run(failing.cc, loginCommand, "beta");
		expect(failing.ctx.showError).toHaveBeenCalledWith("Failed to save API key for Beta: denied");
	});

	it("shows providers configured outside the app in an information dialog", async () => {
		const { cc, dialogs, render } = fakeContext();
		await run(cc, loginCommand, "gamma");
		expect(dialogs).toHaveLength(1);
		expect(render(dialogs[0])).toContain("Gamma env is configured outside");
		dialogs[0]?.handleInput?.("\x1b");
		expect(dialogs).toHaveLength(0);
	});

	it("reports where credentials were saved and refreshes the provider's catalog", async () => {
		const { ctx, cc, modelRuntime } = fakeContext();
		await completeProviderAuthentication(cc, "acme", "Acme", "oauth", ctx.session.model as never);
		expect(ctx.showStatus).toHaveBeenCalledWith(`Logged in to Acme. Credentials saved to ${getAuthPath()}`);
		expect(modelRuntime.refresh).toHaveBeenCalledWith(expect.objectContaining({ providers: ["acme"] }));
	});

	it("completes provider ids with their methods", () => {
		const { cc } = fakeContext();
		expect(loginArgumentCompletions(cc, "acme")?.slice(0, 1)).toEqual([
			{ value: "acme", label: "acme", description: "Acme · subscription/API key" },
		]);
	});
});

describe("/logout", () => {
	it("lists stored credentials and logs out of the selected provider", async () => {
		const { ctx, cc, modelRuntime, selectors, render } = fakeContext();
		await run(cc, logoutCommand);
		expect(render()).toContain("Acme");
		selectors.at(-1)?.handleInput?.("\r");
		await vi.waitFor(() => expect(ctx.showStatus).toHaveBeenCalledWith("Logged out of Acme"));
		expect(modelRuntime.logout).toHaveBeenCalledWith("acme", expect.objectContaining({ signal: expect.anything() }));
	});

	it("explains that there is nothing to remove, and reports unreadable credentials", async () => {
		const empty = fakeContext({ listCredentials: vi.fn(async () => []) });
		await run(empty.cc, logoutCommand);
		expect(empty.selectors).toHaveLength(0);
		expect(empty.ctx.showStatus).toHaveBeenCalledWith(
			"No stored credentials to remove. /logout only removes credentials saved by /login; environment variables and models.json config are unchanged.",
		);

		const unreadable = fakeContext({
			listCredentials: vi.fn(async () => {
				throw new Error("locked");
			}),
		});
		await run(unreadable.cc, logoutCommand);
		expect(unreadable.ctx.showError).toHaveBeenCalledWith("Could not read stored credentials: locked");
	});
});

describe("built-in TUI dialog stack (openDialog)", () => {
	function stackMode() {
		const editor = { render: () => [], invalidate() {}, getText: () => "", setText() {} };
		const mode = Object.assign(Object.create(InteractiveMode.prototype), {
			runtimeHost: { session: { settingsManager: {}, modelRuntime: {} } },
			editor,
			defaultEditor: editor,
			editorContainer: new Container(),
			ui: { setFocus: vi.fn(), requestRender: vi.fn() },
			disposeActiveSelector: vi.fn(),
		});
		mode.extensionUI = new InteractiveExtensionUI({
			ui: mode.ui,
			editorContainer: mode.editorContainer,
			editor: () => mode.editor,
			disposeActiveSelector: () => mode.disposeActiveSelector(),
		} as unknown as ExtensionUIHost);
		const cc = mode.createSharedCommandContext() as CommandContext;
		return { mode, cc, editor };
	}
	const component = (): Component => ({ render: () => [], invalidate() {} });

	it("shows the newest dialog, returns to the one below on close and to the editor at the end", () => {
		const { mode, cc, editor } = stackMode();
		const first = component();
		const second = component();
		const a = cc.openDialog(first);
		const b = cc.openDialog(second);
		expect(mode.editorContainer.children).toEqual([second]);
		b.close();
		expect(mode.editorContainer.children).toEqual([first]);
		expect(mode.ui.setFocus).toHaveBeenLastCalledWith(first);
		b.close();
		a.close();
		expect(mode.editorContainer.children).toEqual([editor]);
	});

	it("closing a hidden dialog leaves the visible one; a UI reset cancels every open dialog", () => {
		const { mode, cc } = stackMode();
		const first = component();
		const second = component();
		const onCancel = vi.fn();
		const a = cc.openDialog(first, onCancel);
		cc.openDialog(second);
		a.close();
		expect(mode.editorContainer.children).toEqual([second]);
		const third = component();
		cc.openDialog(third, onCancel);
		for (const dialog of [...mode.extensionUI.dialogs]) dialog.cancel();
		expect(onCancel).toHaveBeenCalledOnce();
		expect(mode.extensionUI.dialogs).toEqual([]);
	});
});
