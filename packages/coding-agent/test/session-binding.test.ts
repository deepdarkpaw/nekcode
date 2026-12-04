import { describe, expect, it, vi } from "vitest";
import type { ExtensionBindings } from "../src/core/agent-session.ts";
import type { ExtensionUIContext } from "../src/core/extensions/index.ts";
import type { CommandContext } from "../src/modes/shared/commands/context.ts";
import type { ProcessLifecycle } from "../src/modes/shared/process-lifecycle.ts";
import { bindSessionExtensions } from "../src/modes/shared/session-binding.ts";

/** Binds a fake session and returns what it received, with the command context calls. */
async function bind(options: { idle?: boolean } = {}) {
	let bindings: ExtensionBindings | undefined;
	const calls: unknown[][] = [];
	const record =
		(name: string, result?: unknown) =>
		(...args: unknown[]) => {
			calls.push([name, ...args]);
			return result;
		};
	const session = {
		isIdle: options.idle ?? true,
		bindExtensions: async (value: ExtensionBindings) => {
			bindings = value;
		},
		navigateTree: vi.fn(async () => ({ cancelled: false, editorText: "picked" })),
	};
	const ctx = {
		session,
		runtimeHost: { switchSession: vi.fn(async () => ({ cancelled: false })) },
		clearStatusIndicator: record("clearStatusIndicator"),
		createProjectTrustContext: record("createProjectTrustContext"),
		showStatus: record("showStatus"),
		reloadTranscript: record("reloadTranscript"),
		getEditorText: () => "",
		setEditorText: record("setEditorText"),
		flushCompactionQueue: vi.fn(async () => {}),
	} as unknown as CommandContext;
	const lifecycle = { shutdownRequested: false, shutdown: vi.fn(async () => {}) } as unknown as ProcessLifecycle;
	const abort = vi.fn();
	await bindSessionExtensions({
		commandContext: () => ctx,
		uiContext: {} as ExtensionUIContext,
		lifecycle,
		abort,
		reload: async () => {},
		showExtensionError: record("showExtensionError"),
	});
	return { bindings: bindings!, calls, ctx, lifecycle, abort };
}

describe("bindSessionExtensions", () => {
	it("switches sessions like /resume: trust context, then a status line", async () => {
		const { bindings, calls, ctx } = await bind();
		await bindings.commandContextActions!.switchSession("/s.jsonl");
		expect(ctx.runtimeHost.switchSession).toHaveBeenCalledWith(
			"/s.jsonl",
			expect.objectContaining({ projectTrustContextFactory: expect.any(Function) }),
		);
		expect(calls).toEqual([["clearStatusIndicator"], ["showStatus", "Resumed session"]]);
	});

	it("rebuilds the transcript after tree navigation and fills an empty editor", async () => {
		const { bindings, calls, ctx } = await bind();
		expect(await bindings.commandContextActions!.navigateTree("entry")).toEqual({ cancelled: false });
		expect(calls).toEqual([
			["reloadTranscript"],
			["setEditorText", "picked"],
			["showStatus", "Navigated to selected point"],
		]);
		expect(ctx.flushCompactionQueue).toHaveBeenCalledWith({ willRetry: false });
	});

	it("shuts down at once when idle, otherwise only records the request", async () => {
		const idle = await bind({ idle: true });
		idle.bindings.shutdownHandler!();
		expect(idle.lifecycle.shutdownRequested).toBe(true);
		expect(idle.lifecycle.shutdown).toHaveBeenCalledOnce();

		const busy = await bind({ idle: false });
		busy.bindings.shutdownHandler!();
		expect(busy.lifecycle.shutdownRequested).toBe(true);
		expect(busy.lifecycle.shutdown).not.toHaveBeenCalled();
	});

	it("routes abort and extension errors to the frontend", async () => {
		const { bindings, calls, abort } = await bind();
		bindings.abortHandler!();
		bindings.onError!({ extensionPath: "ext.ts", event: "x", error: "boom", stack: "s" });
		expect(abort).toHaveBeenCalledOnce();
		expect(calls).toEqual([["showExtensionError", "ext.ts", "boom", "s"]]);
	});
});
