import { describe, expect, it } from "vitest";
import {
	autocompleteSourceTag,
	createAutocompleteProvider,
	prefixAutocompleteDescription,
} from "../src/modes/shared/autocomplete.ts";

function sessionWith(commandNames: string[]) {
	return {
		promptTemplates: [{ name: "review", description: "Review", sourceInfo: { scope: "project", source: "local" } }],
		extensionRunner: {
			getRegisteredCommands: () =>
				commandNames.map((name) => ({ name, invocationName: name, description: `ext ${name}` })),
		},
		resourceLoader: {
			getSkills: () => ({
				skills: [{ name: "check", description: "Check", filePath: "/s/check.md", sourceInfo: undefined }],
			}),
		},
	};
}

async function suggestions(provider: ReturnType<typeof createAutocompleteProvider>, line: string) {
	const result = await provider.getSuggestions([line], 0, line.length, { signal: new AbortController().signal });
	return result?.items.map((item) => item.value) ?? [];
}

describe("shared autocomplete", () => {
	it("tags resources with their scope and npm/git source", () => {
		expect(autocompleteSourceTag(undefined)).toBeUndefined();
		expect(autocompleteSourceTag({ scope: "user", source: "local" } as never)).toBe("u");
		expect(autocompleteSourceTag({ scope: "project", source: "npm:pkg" } as never)).toBe("p:npm:pkg");
		expect(prefixAutocompleteDescription("Review", { scope: "temporary", source: "cli" } as never)).toBe(
			"[t] Review",
		);
	});

	it("lists built-ins, templates, extension commands not shadowed by reserved names, and skill commands", async () => {
		const skillCommandPaths = new Map<string, string>();
		const provider = createAutocompleteProvider({
			session: sessionWith(["deploy", "debug"]) as never,
			settingsManager: { getEnableSkillCommands: () => true } as never,
			builtins: [{ name: "model", description: "Model" }],
			reservedNames: new Set(["model", "debug"]),
			cwd: process.cwd(),
			fdPath: undefined,
			skillCommandPaths,
		});
		const names = await suggestions(provider, "/");
		expect(names).toEqual(expect.arrayContaining(["model", "review", "deploy", "skill:check"]));
		expect(names).not.toContain("debug");
		expect(skillCommandPaths.get("skill:check")).toBe("/s/check.md");
	});
});
