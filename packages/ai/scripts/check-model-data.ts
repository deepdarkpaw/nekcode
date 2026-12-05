#!/usr/bin/env node

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readModelDataStructure, validateGeneratedModelData, validateModelDataDirectory } from "./model-data.ts";
import { writeModelIndexes } from "./model-index.ts";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

try {
	if (process.argv.includes("--write-index")) {
		const dir = join(packageRoot, "src/providers");
		const structure = readModelDataStructure(packageRoot);
		validateModelDataDirectory(structure, join(dir, "data"));
		writeModelIndexes(dir, Object.keys(structure));
	}
	validateGeneratedModelData(packageRoot);
	console.log("Generated model data is valid.");
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	console.error("\nModel data is missing or stale. Run `npm run hydrate:model-data` from the repository root.");
	process.exitCode = 1;
}
