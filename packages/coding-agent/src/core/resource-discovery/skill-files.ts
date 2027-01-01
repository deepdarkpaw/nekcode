import { type Dirent, existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ignore from "ignore";
import { CONFIG_DIR_NAME } from "../../config.ts";
import { canonicalizePath, isPathWithin } from "../../utils/paths.ts";
import { addIgnoreRules, classifyDirent, toPosixPath } from "./ignore.ts";

export type SkillFormat = "nek" | "claude" | "codex";

/** In collision order. Discovery and trust checks must cover exactly the same working-directory roots. */
export function projectSkillRoots(cwd: string): { dir: string; format: SkillFormat }[] {
	return [
		{ dir: join(cwd, CONFIG_DIR_NAME, "skills"), format: "nek" },
		{ dir: join(cwd, ".claude", "skills"), format: "claude" },
		{ dir: join(cwd, ".codex", "skills"), format: "codex" },
		{ dir: join(cwd, ".agents", "skills"), format: "codex" },
	];
}

/** A SKILL.md owns its whole subtree. Only nek roots also accept standalone Markdown files. */
export function collectSkillEntries(root: string, format: SkillFormat = "nek"): string[] {
	if (!existsSync(root)) return [];
	const files: string[] = [];
	const ig = ignore();
	const linkedDirs = new Set<string>();

	function visit(dir: string): void {
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			// Unreadable directories contribute nothing.
			return;
		}
		addIgnoreRules(ig, dir, root);
		const skill = entries.find((entry) => entry.name === "SKILL.md");
		if (skill && classifyDirent(dir, skill)?.isFile) {
			const path = join(dir, skill.name);
			if (!ig.ignores(toPosixPath(relative(root, path)))) {
				files.push(path);
				return;
			}
		}

		for (const entry of entries) {
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			const kind = classifyDirent(dir, entry);
			if (!kind) continue;
			const path = join(dir, entry.name);
			const rel = toPosixPath(relative(root, path));
			if (ig.ignores(kind.isDir ? `${rel}/` : rel)) continue;
			if (kind.isDir) {
				// Skills are often shared via symlinks. Do not follow a cycle through grouping folders.
				if (entry.isSymbolicLink()) {
					const target = canonicalizePath(path);
					if (linkedDirs.has(target) || isPathWithin(target, canonicalizePath(dir))) continue;
					linkedDirs.add(target);
				}
				visit(path);
			} else if (format === "nek" && dir === root && kind.isFile && entry.name.endsWith(".md")) {
				files.push(path);
			}
		}
	}

	visit(root);
	return files;
}
