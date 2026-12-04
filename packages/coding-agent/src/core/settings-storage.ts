/**
 * Settings persistence: the storage backends (file with cross-process lock, in-memory) and decoding
 * of stored content, including the BOM strip and the migration of old settings formats.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import lockfile from "proper-lockfile";
import { CONFIG_DIR_NAME } from "../config.ts";
import { resolvePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import type { Settings } from "./settings-schema.ts";

export type SettingsScope = "global" | "project";

/** At most one successfully parsed file revision per scope, shared only within one startup. */
export type SettingsReadCache = Partial<Record<SettingsScope, { path: string; revision: string; settings: Settings }>>;

function fileRevision(path: string): string {
	const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
	return stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : "missing";
}

export interface SettingsStorage {
	/** Load an independent settings snapshot, if the backend can identify and reuse unchanged revisions. */
	readSettings?(scope: SettingsScope): Settings;
	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void;
}

export class FileSettingsStorage implements SettingsStorage {
	private globalSettingsPath: string;
	private projectSettingsPath: string;
	private readonly readCache: SettingsReadCache;

	constructor(cwd: string, agentDir: string, readCache: SettingsReadCache = {}) {
		this.readCache = readCache;
		const resolvedCwd = resolvePath(cwd);
		const resolvedAgentDir = resolvePath(agentDir);
		this.globalSettingsPath = join(resolvedAgentDir, "settings.json");
		this.projectSettingsPath = join(resolvedCwd, CONFIG_DIR_NAME, "settings.json");
	}

	readSettings(scope: SettingsScope): Settings {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		const revision = fileRevision(path);
		const cached = this.readCache[scope];
		if (cached?.path === path && cached.revision === revision) return structuredClone(cached.settings);
		let settings: Settings = {};
		this.withLock(scope, (raw) => {
			if (raw) settings = parseSettingsContent(raw);
			return undefined;
		});
		// Never associate an old snapshot with the revision of a simultaneous edit or replacement.
		if (fileRevision(path) === revision)
			this.readCache[scope] = { path, revision, settings: structuredClone(settings) };
		return settings;
	}

	private acquireLockSyncWithRetry(path: string): () => void {
		const maxAttempts = 10;
		const delayMs = 20;
		let lastError: unknown;

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			try {
				return lockfile.lockSync(path, { realpath: false });
			} catch (error) {
				const code =
					typeof error === "object" && error !== null && "code" in error
						? String((error as { code?: unknown }).code)
						: undefined;
				if (code !== "ELOCKED" || attempt === maxAttempts) {
					throw error;
				}
				lastError = error;
				const start = Date.now();
				while (Date.now() - start < delayMs) {
					// Sleep synchronously to avoid changing callers to async.
				}
			}
		}

		throw (lastError as Error) ?? new Error("Failed to acquire settings lock");
	}

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		const dir = dirname(path);

		let release: (() => void) | undefined;
		try {
			// Only create directory and lock if file exists or we need to write
			const fileExists = existsSync(path);
			if (fileExists) {
				release = this.acquireLockSyncWithRetry(path);
			}
			const current = fileExists ? readFileSync(path, "utf-8") : undefined;
			let next = fn(current);
			if (next !== undefined) {
				// Only create directory when we actually need to write
				if (!existsSync(dir)) {
					mkdirSync(dir, { recursive: true });
				}
				if (!release) {
					release = this.acquireLockSyncWithRetry(path);
					// Another process may have created the file before we acquired the lock.
					if (existsSync(path)) next = fn(readFileSync(path, "utf-8"));
				}
				if (next !== undefined) {
					writeFileSync(path, next, "utf-8");
					delete this.readCache[scope];
				}
			}
		} finally {
			if (release) {
				release();
			}
		}
	}
}

export class InMemorySettingsStorage implements SettingsStorage {
	private global: string | undefined;
	private project: string | undefined;

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const current = scope === "global" ? this.global : this.project;
		const next = fn(current);
		if (next !== undefined) {
			if (scope === "global") {
				this.global = next;
			} else {
				this.project = next;
			}
		}
	}
}

/** Parses stored settings text (BOM tolerated) and migrates old formats. Throws on invalid JSON. */
export function parseSettingsContent(content: string): Settings {
	return migrateSettings(JSON.parse(stripBom(content)));
}

/** Migrates old settings formats in place (queueMode, websockets, skills object, retry.maxDelayMs). */
export function migrateSettings(settings: Record<string, unknown>): Settings {
	// Migrate queueMode -> steeringMode
	if ("queueMode" in settings && !("steeringMode" in settings)) {
		settings.steeringMode = settings.queueMode;
		delete settings.queueMode;
	}

	// Migrate legacy websockets boolean -> transport enum
	if (!("transport" in settings) && typeof settings.websockets === "boolean") {
		settings.transport = settings.websockets ? "websocket" : "sse";
		delete settings.websockets;
	}

	// Migrate old skills object format to new array format
	if (
		"skills" in settings &&
		typeof settings.skills === "object" &&
		settings.skills !== null &&
		!Array.isArray(settings.skills)
	) {
		const skillsSettings = settings.skills as {
			enableSkillCommands?: boolean;
			customDirectories?: unknown;
		};
		if (skillsSettings.enableSkillCommands !== undefined && settings.enableSkillCommands === undefined) {
			settings.enableSkillCommands = skillsSettings.enableSkillCommands;
		}
		if (Array.isArray(skillsSettings.customDirectories) && skillsSettings.customDirectories.length > 0) {
			settings.skills = skillsSettings.customDirectories;
		} else {
			delete settings.skills;
		}
	}

	// Migrate retry.maxDelayMs -> retry.provider.maxRetryDelayMs
	if (
		"retry" in settings &&
		typeof settings.retry === "object" &&
		settings.retry !== null &&
		!Array.isArray(settings.retry)
	) {
		const retrySettings = settings.retry as Record<string, unknown>;
		const providerSettings =
			typeof retrySettings.provider === "object" && retrySettings.provider !== null
				? (retrySettings.provider as Record<string, unknown>)
				: undefined;
		if (
			typeof retrySettings.maxDelayMs === "number" &&
			(providerSettings?.maxRetryDelayMs === undefined || providerSettings?.maxRetryDelayMs === null)
		) {
			retrySettings.provider = {
				...(providerSettings ?? {}),
				maxRetryDelayMs: retrySettings.maxDelayMs,
			};
		}
		delete retrySettings.maxDelayMs;
	}

	return settings as Settings;
}
