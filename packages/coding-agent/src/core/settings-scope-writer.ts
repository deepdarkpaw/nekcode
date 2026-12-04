/**
 * Writing one settings scope (global or project) back to its file.
 *
 * A scope remembers which fields this process changed ({@link DirtyFields}). A write takes a
 * snapshot of the scope's settings and of the dirty fields, and later, under the file lock, puts
 * only those fields over what the file holds now: other processes' changes to other fields are
 * kept. For object fields changed key by key (`compaction.enabled`), only the changed keys are
 * written; arrays and other values replace the file's value whole.
 */

import { stripBom } from "../utils/text.ts";
import type { Settings } from "./settings-schema.ts";
import { migrateSettings } from "./settings-storage.ts";

/** Fields of one scope changed in this process since the last completed write. */
export interface DirtyFields {
	fields: Set<keyof Settings>;
	/** Changed keys of object fields that were changed key by key. */
	nested: Map<keyof Settings, Set<string>>;
}

export function createDirtyFields(): DirtyFields {
	return { fields: new Set(), nested: new Map() };
}

export function markDirty(dirty: DirtyFields, field: keyof Settings, nestedKey?: string): void {
	dirty.fields.add(field);
	if (!nestedKey) return;
	let keys = dirty.nested.get(field);
	if (!keys) {
		keys = new Set();
		dirty.nested.set(field, keys);
	}
	keys.add(nestedKey);
}

export function clearDirty(dirty: DirtyFields): void {
	dirty.fields.clear();
	dirty.nested.clear();
}

/** An independent copy, so marks made after a write is queued do not change that write. */
export function snapshotDirty(dirty: DirtyFields): DirtyFields {
	const nested = new Map<keyof Settings, Set<string>>();
	for (const [field, keys] of dirty.nested) nested.set(field, new Set(keys));
	return { fields: new Set(dirty.fields), nested };
}

/**
 * The settings to write: `fileSettings` (what the file holds now) with the dirty fields taken from
 * `snapshot`.
 */
export function mergeDirtyFields(fileSettings: Settings, snapshot: Settings, dirty: DirtyFields): Settings {
	const merged: Record<string, unknown> = { ...fileSettings };
	for (const field of dirty.fields) {
		const value = snapshot[field];
		const nestedKeys = dirty.nested.get(field);
		if (nestedKeys && typeof value === "object" && value !== null) {
			const mergedNested = { ...((fileSettings[field] as Record<string, unknown> | undefined) ?? {}) };
			for (const key of nestedKeys) mergedNested[key] = (value as Record<string, unknown>)[key];
			merged[field] = mergedNested;
		} else {
			merged[field] = value;
		}
	}
	return merged as Settings;
}

/** {@link mergeDirtyFields} over the raw file content (`undefined` when there is no file), as JSON. */
export function mergeDirtyFieldsIntoContent(
	current: string | undefined,
	snapshot: Settings,
	dirty: DirtyFields,
): string {
	const fileSettings = current ? migrateSettings(JSON.parse(stripBom(current)) as Record<string, unknown>) : {};
	return JSON.stringify(mergeDirtyFields(fileSettings, snapshot, dirty), null, 2);
}
