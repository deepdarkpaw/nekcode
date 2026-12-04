import { describe, expect, it } from "vitest";
import {
	createDirtyFields,
	markDirty,
	mergeDirtyFields,
	mergeDirtyFieldsIntoContent,
	snapshotDirty,
} from "../src/core/settings-scope-writer.ts";

describe("settings scope writer", () => {
	it("writes only dirty fields over the file and keeps other processes' fields", () => {
		const dirty = createDirtyFields();
		markDirty(dirty, "theme");
		const merged = mergeDirtyFields(
			{ theme: "dark", quietStartup: true },
			{ theme: "light", quietStartup: false },
			dirty,
		);
		expect(merged).toEqual({ theme: "light", quietStartup: true });
	});

	it("writes only the changed keys of a field changed key by key; arrays replace", () => {
		const dirty = createDirtyFields();
		markDirty(dirty, "compaction", "enabled");
		markDirty(dirty, "packages");
		const merged = mergeDirtyFields(
			{ compaction: { reserveTokens: 1000 }, packages: ["a", "b"] },
			{ compaction: { enabled: false, reserveTokens: 5 }, packages: ["c"] },
			dirty,
		);
		expect(merged).toEqual({ compaction: { enabled: false, reserveTokens: 1000 }, packages: ["c"] });
	});

	it("a snapshot ignores later marks", () => {
		const dirty = createDirtyFields();
		markDirty(dirty, "compaction", "enabled");
		const snapshot = snapshotDirty(dirty);
		markDirty(dirty, "theme");
		markDirty(dirty, "compaction", "reserveTokens");
		expect([...snapshot.fields]).toEqual(["compaction"]);
		expect([...snapshot.nested.get("compaction")!]).toEqual(["enabled"]);
	});

	it("reads the current file content with a BOM, or none", () => {
		const dirty = createDirtyFields();
		markDirty(dirty, "theme");
		expect(JSON.parse(mergeDirtyFieldsIntoContent('\uFEFF{"quietStartup":true}', { theme: "x" }, dirty))).toEqual({
			quietStartup: true,
			theme: "x",
		});
		expect(JSON.parse(mergeDirtyFieldsIntoContent(undefined, { theme: "x" }, dirty))).toEqual({ theme: "x" });
	});
});
