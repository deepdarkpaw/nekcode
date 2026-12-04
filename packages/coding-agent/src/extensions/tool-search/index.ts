/** Built-in tool discovery extension. */

import type { ExtensionFactory, ToolNamespace } from "../../core/extensions/types.ts";
import {
	DEFAULT_SOURCE_WAIT_MS,
	getPendingDeferredSources,
	PENDING_SOURCES_CHANGED,
	waitForDeferredSources,
} from "./pending.ts";
import { createToolSearchDescription, createToolSearchToolDefinition, isToolSearchTool } from "./tool.ts";

/** Declare tool_search only while registered deferred tools remain inactive. */
export function createToolSearchExtension(options: { sourceWaitMs?: number } = {}): ExtensionFactory {
	return (pi) => {
		const definition = {
			...createToolSearchToolDefinition({
				tools: pi,
				beforeSearch: (signal) =>
					waitForDeferredSources(pi.events, options.sourceWaitMs ?? DEFAULT_SOURCE_WAIT_MS, signal),
			}),
			defaultActive: false,
		};
		pi.registerTool(definition);
		let syncing = false;
		const sync = (): void => {
			if (syncing) return;
			let registered = pi.getAllTools();
			const search = registered.find(isToolSearchTool);
			if (!search || search.exposure === "hidden") return;
			syncing = true;
			try {
				let nextActive = pi.getActiveTools();
				let active = new Set(nextActive);
				const isInactiveDeferred = (tool: (typeof registered)[number]) =>
					tool.exposure === "deferred" && !active.has(tool.name);
				const pending = getPendingDeferredSources(pi.events);
				const sources = new Map<string, ToolNamespace>(
					pending.map((source) => [source.namespace.name, source.namespace]),
				);
				for (const tool of registered) {
					if (tool.namespace && isInactiveDeferred(tool)) sources.set(tool.namespace.name, tool.namespace);
				}
				const description = createToolSearchDescription([...sources.values()]);
				if (description !== definition.description) {
					definition.description = description;
					pi.registerTool({ ...definition });
					// Registering refreshes the registry, which may change the tools and the active set: read them again.
					registered = pi.getAllTools();
					nextActive = pi.getActiveTools();
					active = new Set(nextActive);
				}
				const hasDeferred = registered.some(isInactiveDeferred);
				const hasPending = getPendingDeferredSources(pi.events).length > 0;
				const enabled = nextActive.includes(definition.name);
				if ((hasDeferred || hasPending) && !enabled) pi.setActiveTools([...nextActive, definition.name]);
				else if (!hasDeferred && !hasPending && enabled)
					pi.setActiveTools(nextActive.filter((name) => name !== definition.name));
			} finally {
				syncing = false;
			}
		};
		pi.on("session_start", sync);
		pi.events.on("tools_changed", sync);
		pi.events.on(PENDING_SOURCES_CHANGED, sync);
	};
}

export default createToolSearchExtension();
