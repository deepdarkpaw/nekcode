/**
 * Editor autocomplete shared by both frontends: slash commands from prompt templates, extensions
 * and skills (tagged with where they come from), `@skill:` mentions, and extension wrappers around
 * the provider. Each frontend adds its own built-in commands and their argument completions.
 */

import { type AutocompleteProvider, CombinedAutocompleteProvider, type SlashCommand } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { AutocompleteProviderFactory } from "../../core/extensions/index.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import type { SourceInfo } from "../../core/source-info.ts";
import { parseGitUrl } from "../../utils/git.ts";
import { type MentionTarget, withMentionCompletions } from "../interactive/mention-autocomplete.ts";

/** Where a resource comes from, for autocomplete: `u`/`p`/`t` scope, plus npm or git source. */
export function autocompleteSourceTag(sourceInfo?: SourceInfo): string | undefined {
	if (!sourceInfo) return undefined;
	const scopePrefix = sourceInfo.scope === "user" ? "u" : sourceInfo.scope === "project" ? "p" : "t";
	const source = sourceInfo.source.trim();
	if (source === "auto" || source === "local" || source === "cli") return scopePrefix;
	if (source.startsWith("npm:")) return `${scopePrefix}:${source}`;
	const gitSource = parseGitUrl(source);
	if (gitSource) {
		const ref = gitSource.ref ? `@${gitSource.ref}` : "";
		return `${scopePrefix}:git:${gitSource.host}/${gitSource.path}${ref}`;
	}
	return scopePrefix;
}

/** `[tag] description` for a resource with a source. */
export function prefixAutocompleteDescription(
	description: string | undefined,
	sourceInfo?: SourceInfo,
): string | undefined {
	const sourceTag = autocompleteSourceTag(sourceInfo);
	if (!sourceTag) return description;
	return description ? `[${sourceTag}] ${description}` : `[${sourceTag}]`;
}

/**
 * The editor's autocomplete: `builtins` first, then prompt templates, extension commands (except
 * those shadowed by a built-in), and `skill:` commands when enabled. `skillCommandPaths` receives
 * each skill command's file. `@skill:name` mentions are offered either way.
 */
export function createAutocompleteProvider(options: {
	session: AgentSession;
	settingsManager: SettingsManager;
	builtins: SlashCommand[];
	/** Names extension commands may not take (default: the `builtins`; OpenTUI adds hidden built-ins). */
	reservedNames?: ReadonlySet<string>;
	cwd: string;
	fdPath: string | null | undefined;
	skillCommandPaths?: Map<string, string>;
}): AutocompleteProvider {
	const { session, builtins } = options;
	const templateCommands: SlashCommand[] = session.promptTemplates.map((template) => ({
		name: template.name,
		description: prefixAutocompleteDescription(template.description, template.sourceInfo),
		...(template.argumentHint && { argumentHint: template.argumentHint }),
	}));
	const builtinNames = options.reservedNames ?? new Set(builtins.map((command) => command.name));
	const extensionCommands: SlashCommand[] = session.extensionRunner
		.getRegisteredCommands()
		.filter((command) => !builtinNames.has(command.name))
		.map((command) => ({
			name: command.invocationName,
			description: prefixAutocompleteDescription(command.description, command.sourceInfo),
			getArgumentCompletions: command.getArgumentCompletions,
		}));
	const skills = session.resourceLoader.getSkills().skills;
	options.skillCommandPaths?.clear();
	const skillCommands: SlashCommand[] = [];
	if (options.settingsManager.getEnableSkillCommands()) {
		for (const skill of skills) {
			const name = `skill:${skill.name}`;
			options.skillCommandPaths?.set(name, skill.filePath);
			skillCommands.push({ name, description: prefixAutocompleteDescription(skill.description, skill.sourceInfo) });
		}
	}
	const skillMentions: MentionTarget[] = skills.map((skill) => ({
		kind: "skill",
		name: skill.name,
		description: prefixAutocompleteDescription(skill.description, skill.sourceInfo),
	}));
	const provider = new CombinedAutocompleteProvider(
		[...builtins, ...templateCommands, ...extensionCommands, ...skillCommands],
		options.cwd,
		options.fdPath ?? undefined,
	);
	return withMentionCompletions(provider, () => skillMentions);
}

/** Apply extension wrappers in order; their trigger characters are merged onto the result. */
export function wrapAutocompleteProvider(
	provider: AutocompleteProvider,
	wrappers: readonly AutocompleteProviderFactory[],
): AutocompleteProvider {
	let wrapped = provider;
	const triggerCharacters: string[] = [];
	for (const wrap of wrappers) {
		wrapped = wrap(wrapped);
		triggerCharacters.push(...(wrapped.triggerCharacters ?? []));
	}
	if (triggerCharacters.length > 0) wrapped.triggerCharacters = [...new Set(triggerCharacters)];
	return wrapped;
}
