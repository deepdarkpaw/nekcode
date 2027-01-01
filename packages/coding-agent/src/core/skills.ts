import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getAgentDir } from "../config.ts";
import { parseFrontmatter } from "../utils/frontmatter.ts";
import { isPathWithin, resolvePath } from "../utils/paths.ts";
import { getYaml } from "../utils/yaml.lazy.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import { collectSkillEntries, projectSkillRoots, type SkillFormat } from "./resource-discovery/skill-files.ts";
import { dedupeNamedResources } from "./resource-name-resolution.ts";
import { createSyntheticSourceInfo, type SourceInfo } from "./source-info.ts";

/** Max name length per spec */
const MAX_NAME_LENGTH = 64;

/** Max description length per spec */
const MAX_DESCRIPTION_LENGTH = 1024;

export interface SkillFrontmatter {
	name?: string;
	description?: string;
	"disable-model-invocation"?: boolean;
	[key: string]: unknown;
}

export interface Skill {
	name: string;
	description: string;
	filePath: string;
	baseDir: string;
	sourceInfo: SourceInfo;
	disableModelInvocation: boolean;
}

export interface LoadSkillsResult {
	skills: Skill[];
	diagnostics: ResourceDiagnostic[];
}

/**
 * Validate skill name per Agent Skills spec.
 * Returns array of validation error messages (empty if valid).
 */
function validateName(name: string): string[] {
	const errors: string[] = [];

	if (name.length > MAX_NAME_LENGTH) {
		errors.push(`name exceeds ${MAX_NAME_LENGTH} characters (${name.length})`);
	}

	if (!/^[a-z0-9-]+$/.test(name)) {
		errors.push(`name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)`);
	}

	if (name.startsWith("-") || name.endsWith("-")) {
		errors.push(`name must not start or end with a hyphen`);
	}

	if (name.includes("--")) {
		errors.push(`name must not contain consecutive hyphens`);
	}

	return errors;
}

/**
 * Validate description per Agent Skills spec.
 */
function validateDescription(description: unknown): string[] {
	const errors: string[] = [];

	if (typeof description !== "string" || description.trim() === "") {
		errors.push("description is required");
	} else if (description.length > MAX_DESCRIPTION_LENGTH) {
		errors.push(`description exceeds ${MAX_DESCRIPTION_LENGTH} characters (${description.length})`);
	}

	return errors;
}

export interface LoadSkillsFromDirOptions {
	/** Directory to scan for skills */
	dir: string;
	/** Source identifier for these skills */
	source: string;
	/** Discovery and metadata conventions; defaults to nek. */
	format?: SkillFormat;
}

function createSkillSourceInfo(filePath: string, baseDir: string, source: string): SourceInfo {
	switch (source) {
		case "user":
			return createSyntheticSourceInfo(filePath, {
				source: "local",
				scope: "user",
				baseDir,
			});
		case "project":
			return createSyntheticSourceInfo(filePath, {
				source: "local",
				scope: "project",
				baseDir,
			});
		case "path":
			return createSyntheticSourceInfo(filePath, {
				source: "local",
				baseDir,
			});
		default:
			return createSyntheticSourceInfo(filePath, { source, baseDir });
	}
}

/**
 * Load skills from a directory.
 *
 * Discovery rules:
 * - if a directory contains SKILL.md, treat it as a skill root and do not recurse further
 * - otherwise, load direct .md children in the root for nek format only
 * - recurse into subdirectories to find SKILL.md
 */
export function loadSkillsFromDir(options: LoadSkillsFromDirOptions): LoadSkillsResult {
	const { dir, source, format } = options;
	return loadSkillFiles(collectSkillEntries(dir, format), source, format);
}

function loadSkillFiles(files: string[], source: string, format: SkillFormat = "nek"): LoadSkillsResult {
	const skills: Skill[] = [];
	const diagnostics: ResourceDiagnostic[] = [];
	for (const file of files) {
		const result = loadSkillFromFile(file, source, format);
		if (result.skill) skills.push(result.skill);
		diagnostics.push(...result.diagnostics);
	}
	return { skills, diagnostics };
}

/** Only read Codex's invocation policy, never its tool dependencies or runtime configuration. */
function codexRequiresExplicitInvocation(skillDir: string, diagnostics: ResourceDiagnostic[]): boolean {
	const path = join(skillDir, "agents", "openai.yaml");
	try {
		const stat = statSync(path, { throwIfNoEntry: false });
		if (!stat) return false;
		if (!stat.isFile()) throw new Error("Expected a file");
		const metadata = getYaml().parse(readFileSync(path, "utf-8"));
		const allowed = metadata?.policy?.allow_implicit_invocation;
		if (allowed !== undefined && typeof allowed !== "boolean") {
			throw new Error("policy.allow_implicit_invocation must be a boolean");
		}
		return allowed === false;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		diagnostics.push({
			type: "warning",
			message: `Cannot read skill policy; explicit invocation only: ${reason}`,
			path,
		});
		return true;
	}
}

function loadSkillFromFile(
	filePath: string,
	source: string,
	format: SkillFormat,
): { skill: Skill | null; diagnostics: ResourceDiagnostic[] } {
	const diagnostics: ResourceDiagnostic[] = [];
	const isDeclaredSkill = basename(filePath) === "SKILL.md";

	let rawContent: string;
	try {
		rawContent = readFileSync(filePath, "utf-8");
	} catch (error) {
		const message = error instanceof Error ? error.message : "failed to read skill file";
		diagnostics.push({ type: "warning", message, path: filePath });
		return { skill: null, diagnostics };
	}

	let frontmatter: SkillFrontmatter;
	let body: string;
	try {
		({ frontmatter, body } = parseFrontmatter<SkillFrontmatter>(rawContent));
	} catch (error) {
		if (isDeclaredSkill) {
			const message = error instanceof Error ? error.message : "failed to parse skill file";
			diagnostics.push({ type: "warning", message, path: filePath });
		}
		return { skill: null, diagnostics };
	}

	// Claude Code permits a body-only SKILL.md and uses the first paragraph for routing.
	const description =
		format === "claude" && isDeclaredSkill && frontmatter.description === undefined
			? body
					.trimStart()
					.slice(0, MAX_DESCRIPTION_LENGTH)
					.split(/\n[ \t]*\n/, 1)[0]
					.trim()
			: frontmatter.description;
	const hasDescription = typeof description === "string" && description.trim() !== "";
	if (!isDeclaredSkill && !hasDescription) {
		return { skill: null, diagnostics };
	}

	const skillDir = dirname(filePath);
	const parentDirName = basename(skillDir);

	// Validate description
	const descErrors = validateDescription(description);
	for (const error of descErrors) {
		diagnostics.push({ type: "warning", message: error, path: filePath });
	}

	// Use name from frontmatter, or fall back to parent directory name
	const frontmatterName = typeof frontmatter.name === "string" ? frontmatter.name : undefined;
	const name = frontmatterName || parentDirName;

	// Validate name
	const nameErrors = validateName(name);
	for (const error of nameErrors) {
		diagnostics.push({ type: "warning", message: error, path: filePath });
	}

	// Still load the skill even with warnings, unless description is missing or empty.
	if (!hasDescription) {
		return { skill: null, diagnostics };
	}

	return {
		skill: {
			name,
			description,
			filePath,
			baseDir: skillDir,
			sourceInfo: createSkillSourceInfo(filePath, skillDir, source),
			disableModelInvocation:
				frontmatter["disable-model-invocation"] === true ||
				(format === "codex" && isDeclaredSkill && codexRequiresExplicitInvocation(skillDir, diagnostics)),
		},
		diagnostics,
	};
}

/**
 * Format skills for inclusion in a system prompt.
 * Uses XML format per Agent Skills standard.
 * See: https://agentskills.io/integrate-skills
 *
 * Skills with disableModelInvocation=true are excluded from the prompt
 * (they can only be invoked explicitly via /skill:name commands).
 */
export function formatSkillsForPrompt(skills: Skill[], fileReadTool: "read" | "bash" = "read"): string {
	const visibleSkills = skills.filter((s) => !s.disableModelInvocation);

	if (visibleSkills.length === 0) {
		return "";
	}

	const lines = [
		"\n\nThe following skills provide specialized instructions for specific tasks.",
		fileReadTool === "read"
			? "Use the read tool to load a skill's file when the task matches its description."
			: "Use bash to load a skill's file when the task matches its description.",
		"When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
		"",
		"<available_skills>",
	];

	for (const skill of visibleSkills) {
		lines.push("  <skill>");
		lines.push(`    <name>${escapeXml(skill.name)}</name>`);
		lines.push(`    <description>${escapeXml(skill.description)}</description>`);
		lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
		lines.push("  </skill>");
	}

	lines.push("</available_skills>");

	return lines.join("\n");
}

function escapeXml(str: string): string {
	return str
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

export interface LoadSkillsOptions {
	/** Working directory for project-local skills. */
	cwd: string;
	/** Agent config directory for global skills. */
	agentDir: string;
	/** Explicit skill paths (files or directories) */
	skillPaths: string[];
	/** Include default skills directories. */
	includeDefaults: boolean;
	/** Set to false to skip project defaults while retaining user defaults and explicit paths. */
	projectTrusted?: boolean;
}

/** Load skills and report collisions using the configured loading order. */
export function loadSkills(options: LoadSkillsOptions): LoadSkillsResult {
	const loaded = loadSkillCandidates(options);
	const { resources, diagnostics } = dedupeNamedResources(loaded.skills, "skill");
	return { skills: resources, diagnostics: [...loaded.diagnostics, ...diagnostics] };
}

/** Parse skills before name collision resolution, preserving each valid candidate's path. */
export function loadSkillCandidates(options: LoadSkillsOptions): LoadSkillsResult {
	const { agentDir, skillPaths, includeDefaults } = options;
	const resolvedCwd = resolvePath(options.cwd);
	const resolvedAgentDir = resolvePath(agentDir ?? getAgentDir());
	const skills: Skill[] = [];
	const diagnostics: ResourceDiagnostic[] = [];

	function addSkills(result: LoadSkillsResult): void {
		for (const skill of result.skills) skills.push(skill);
		for (const diagnostic of result.diagnostics) diagnostics.push(diagnostic);
	}

	const userSkillsDir = join(resolvedAgentDir, "skills");
	const projectRoots = projectSkillRoots(resolvedCwd);
	if (includeDefaults) {
		// Match DefaultPackageManager's project-before-user precedence.
		if (options.projectTrusted !== false) {
			for (const root of projectRoots) {
				addSkills(loadSkillsFromDir({ ...root, source: "project" }));
			}
		}
		addSkills(loadSkillsFromDir({ dir: userSkillsDir, source: "user" }));
	}

	for (const rawPath of skillPaths) {
		const resolvedPath = resolvePath(rawPath, resolvedCwd, { trim: true });
		if (!existsSync(resolvedPath)) {
			diagnostics.push({ type: "warning", message: "skill path does not exist", path: resolvedPath });
			continue;
		}

		try {
			const stats = statSync(resolvedPath);
			// Session and GUI loaders pass the already filtered files, not the original skill roots.
			const project = projectRoots.find(({ dir }) => isPathWithin(dir, resolvedPath));
			const source = project ? "project" : isPathWithin(userSkillsDir, resolvedPath) ? "user" : "path";
			if (stats.isDirectory()) {
				addSkills(loadSkillsFromDir({ dir: resolvedPath, source, format: project?.format }));
			} else if (stats.isFile() && resolvedPath.endsWith(".md")) {
				addSkills(loadSkillFiles([resolvedPath], source, project?.format));
			} else {
				diagnostics.push({ type: "warning", message: "skill path is not a markdown file", path: resolvedPath });
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : "failed to read skill path";
			diagnostics.push({ type: "warning", message, path: resolvedPath });
		}
	}

	return { skills, diagnostics };
}
