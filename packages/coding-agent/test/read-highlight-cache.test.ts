import type { TUI } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, test, vi } from "vitest";

const highlightCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/utils/syntax-highlight.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/utils/syntax-highlight.ts")>();
	return {
		...actual,
		highlight: (...args: Parameters<typeof actual.highlight>) => {
			highlightCalls.count++;
			return actual.highlight(...args);
		},
	};
});

import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const source = Array.from({ length: 40 }, (_, index) => `export const value${index} = ${index};`).join("\n");

function readComponent(): ToolExecutionComponent {
	const component = new ToolExecutionComponent(
		"read",
		"tool-read-highlight",
		{ path: "src/example.ts" },
		{},
		createReadToolDefinition(process.cwd()),
		{ requestRender: () => {} } as unknown as TUI,
		process.cwd(),
	);
	component.updateResult({ content: [{ type: "text", text: source }], details: undefined, isError: false }, false);
	return component;
}

describe("read result highlighting", () => {
	beforeEach(() => {
		initTheme("dark");
		highlightCalls.count = 0;
	});

	test("toggling expansion highlights the output once", () => {
		const component = readComponent();
		component.setExpanded(true);
		const expanded = stripAnsi(component.render(120).join("\n"));
		expect(expanded).toContain("export const value39 = 39;");
		expect(highlightCalls.count).toBe(1);

		for (let round = 0; round < 3; round++) {
			component.setExpanded(false);
			component.render(120);
			component.setExpanded(true);
			expect(stripAnsi(component.render(120).join("\n"))).toBe(expanded);
		}
		expect(highlightCalls.count).toBe(1);
	});

	test("a theme change highlights again", () => {
		const component = readComponent();
		component.setExpanded(true);
		component.render(120);
		initTheme("light");
		component.invalidate();
		component.render(120);
		expect(highlightCalls.count).toBe(2);
	});
});
