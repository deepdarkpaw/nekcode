import { createRequire } from "node:module";
import type * as Yaml from "yaml";
import { isBunBinary, isBundledNode } from "../config.ts";

let yaml: typeof Yaml | undefined;

/** YAML is synchronous. Resolve the original package only for real frontmatter, nek.yaml, or a plan write. */
export function getYaml(): typeof Yaml {
	// Literal require embeds the parser in both distributed bundles; native Node resolves from this package.
	yaml ??= (isBunBinary || isBundledNode ? require("yaml") : createRequire(import.meta.url)("yaml")) as typeof Yaml;
	return yaml;
}
