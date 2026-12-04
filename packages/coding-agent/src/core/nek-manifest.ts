import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { stripBom } from "../utils/text.ts";

export interface NekManifest {
	extensions?: string[];
	skills?: string[];
	prompts?: string[];
	themes?: string[];
}

const RESOURCE_FIELDS = ["extensions", "skills", "prompts", "themes"] as const;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readNekManifest(packageJsonPath: string): NekManifest | null {
	try {
		const pkg: unknown = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf-8")));
		if (!isObject(pkg) || !isObject(pkg.nek)) {
			return null;
		}

		const manifest: NekManifest = {};
		for (const field of RESOURCE_FIELDS) {
			const entries = pkg.nek[field];
			if (Array.isArray(entries) && entries.every((entry) => typeof entry === "string")) {
				manifest[field] = entries;
			}
		}
		return manifest;
	} catch {
		return null;
	}
}

/**
 * Extension entry points of a directory: the existing files declared in `package.json` `nek.extensions`,
 * else `index.ts`, else `index.js`. Returns null when the directory declares none. Only inspects local
 * files; nothing is imported.
 */
export function resolveExtensionDirectoryEntries(dir: string): string[] | null {
	const packageJsonPath = join(dir, "package.json");
	if (existsSync(packageJsonPath)) {
		const manifest = readNekManifest(packageJsonPath);
		if (manifest?.extensions?.length) {
			const entries = manifest.extensions
				.map((extPath) => resolve(dir, extPath))
				.filter((resolvedExtPath) => existsSync(resolvedExtPath));
			if (entries.length > 0) {
				return entries;
			}
		}
	}

	for (const index of ["index.ts", "index.js"]) {
		const indexPath = join(dir, index);
		if (existsSync(indexPath)) {
			return [indexPath];
		}
	}
	return null;
}
