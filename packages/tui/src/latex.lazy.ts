import { createRequire } from "node:module";
import type * as Latex from "./latex.ts";

export type { RenderLatexOptions } from "./latex.ts";

let implementation: typeof Latex.renderLatex | undefined;

/** Markdown rendering is synchronous; load the parser only for the first actual math expression. */
export const renderLatex: typeof Latex.renderLatex = (source, options) => {
	if (!implementation) {
		// The literal require is bundled by esbuild and Bun. Native Node ESM resolves beside this source/dist module.
		const module: typeof Latex =
			typeof require === "function" && !import.meta.url.endsWith(".ts")
				? require("./latex.js")
				: createRequire(import.meta.url)(import.meta.url.endsWith(".ts") ? "./latex.ts" : "./latex.js");
		implementation = module.renderLatex;
	}
	return implementation(source, options);
};
