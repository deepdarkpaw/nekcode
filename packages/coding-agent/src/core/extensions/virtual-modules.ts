import * as bundledPiAgentCore from "@earendil-works/pi-agent-core";
import * as bundledPiAiOauth from "@earendil-works/pi-ai/oauth";
import * as bundledPiAiProviders from "@earendil-works/pi-ai/providers/all";
import * as bundledPiTui from "@earendil-works/pi-tui";
// This import is safe because loader.ts exports are not re-exported from index.ts.
// Extensions can therefore import from @earendil-works/pi-coding-agent.
import * as bundledPiCodingAgent from "../../index.ts";

/** Materialize the TypeBox compatibility surface only when jiti imports an external extension. */
export async function createVirtualModules(): Promise<Record<string, unknown>> {
	const [bundledTypebox, bundledTypeboxCompile, bundledTypeboxValue, bundledPiAiCompat] = await Promise.all([
		import("typebox"),
		import("typebox/compile"),
		import("typebox/value"),
		import("./pi-ai-extension-view.ts"),
	]);
	return {
		typebox: bundledTypebox,
		"typebox/compile": bundledTypeboxCompile,
		"typebox/value": bundledTypeboxValue,
		"@sinclair/typebox": bundledTypebox,
		"@sinclair/typebox/compile": bundledTypeboxCompile,
		"@sinclair/typebox/value": bundledTypeboxValue,
		"@earendil-works/pi-agent-core": bundledPiAgentCore,
		"@earendil-works/pi-tui": bundledPiTui,
		// Extensions resolve the pi-ai root to the compat entrypoint (a strict
		// superset of the core entrypoint): existing extensions using the old
		// global API keep working at runtime until compat is removed.
		"@earendil-works/pi-ai": bundledPiAiCompat,
		"@earendil-works/pi-ai/compat": bundledPiAiCompat,
		"@earendil-works/pi-ai/oauth": bundledPiAiOauth,
		"@earendil-works/pi-ai/providers/all": bundledPiAiProviders,
		"@earendil-works/pi-coding-agent": bundledPiCodingAgent,
		"@mariozechner/pi-agent-core": bundledPiAgentCore,
		"@mariozechner/pi-tui": bundledPiTui,
		"@mariozechner/pi-ai": bundledPiAiCompat,
		"@mariozechner/pi-ai/compat": bundledPiAiCompat,
		"@mariozechner/pi-ai/oauth": bundledPiAiOauth,
		"@mariozechner/pi-ai/providers/all": bundledPiAiProviders,
		"@mariozechner/pi-coding-agent": bundledPiCodingAgent,
	};
}
