/**
 * Ignore rules and directory-entry helpers shared by package resource discovery
 * (`package-manager.ts`) and skill discovery (`skills.ts`). Each caller keeps its own recursion
 * strategy; only the rule parsing, dirent classification, and the one-level file scan live here.
 */

import { type Dirent, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ignore from "ignore";

/** Ignore files honored in every scanned directory. */
export const IGNORE_FILE_NAMES = [".gitignore", ".ignore", ".fdignore"];

export type IgnoreMatcher = ReturnType<typeof ignore>;

export function toPosixPath(p: string): string {
	return p.split(sep).join("/");
}

/**
 * Rebases one ignore-file line onto `prefix` (the directory relative to the scan root).
 * Blank lines and comments yield null; `!` negation, `\!`/`\#` escapes and a leading `/` are kept
 * with gitignore semantics.
 */
export function prefixIgnorePattern(line: string, prefix: string): string | null {
	const trimmed = line.trim();
	if (!trimmed) return null;
	if (trimmed.startsWith("#") && !trimmed.startsWith("\\#")) return null;

	let pattern = line;
	let negated = false;

	if (pattern.startsWith("!")) {
		negated = true;
		pattern = pattern.slice(1);
	} else if (pattern.startsWith("\\!")) {
		pattern = pattern.slice(1);
	}

	if (pattern.startsWith("/")) {
		pattern = pattern.slice(1);
	}

	const prefixed = prefix ? `${prefix}${pattern}` : pattern;
	return negated ? `!${prefixed}` : prefixed;
}

/** Adds the ignore files found in `dir` to `ig`, rebased relative to `rootDir`. */
export function addIgnoreRules(ig: IgnoreMatcher, dir: string, rootDir: string): void {
	const relativeDir = relative(rootDir, dir);
	const prefix = relativeDir ? `${toPosixPath(relativeDir)}/` : "";

	for (const filename of IGNORE_FILE_NAMES) {
		const ignorePath = join(dir, filename);
		if (!existsSync(ignorePath)) continue;
		try {
			const content = readFileSync(ignorePath, "utf-8");
			const patterns = content
				.split(/\r?\n/)
				.map((line) => prefixIgnorePattern(line, prefix))
				.filter((line): line is string => Boolean(line));
			if (patterns.length > 0) {
				ig.add(patterns);
			}
		} catch {}
	}
}

/** Whether a dirent is a file or directory, following symlinks. Undefined for broken symlinks. */
export function classifyDirent(dir: string, entry: Dirent): { isDir: boolean; isFile: boolean } | undefined {
	if (!entry.isSymbolicLink()) return { isDir: entry.isDirectory(), isFile: entry.isFile() };
	try {
		const stats = statSync(join(dir, entry.name));
		return { isDir: stats.isDirectory(), isFile: stats.isFile() };
	} catch {
		return undefined;
	}
}

/**
 * Files directly in `dir` whose names end with `suffix`, honoring the directory's ignore files and
 * skipping dot entries and `node_modules`. Does not recurse.
 */
export function collectShallowFiles(dir: string, suffix: string): string[] {
	const entries: string[] = [];
	if (!existsSync(dir)) return entries;

	const ig = ignore();
	addIgnoreRules(ig, dir, dir);

	try {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name.startsWith(".")) continue;
			if (entry.name === "node_modules") continue;
			const kind = classifyDirent(dir, entry);
			if (!kind) continue;
			const fullPath = join(dir, entry.name);
			if (ig.ignores(toPosixPath(relative(dir, fullPath)))) continue;
			if (kind.isFile && entry.name.endsWith(suffix)) entries.push(fullPath);
		}
	} catch {
		// Unreadable directories contribute nothing.
	}

	return entries;
}
