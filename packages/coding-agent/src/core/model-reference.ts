/** Split at the longest registered provider prefix; both the provider and model ID may contain slashes. */
export function splitProviderPrefix(
	text: string,
	resolveProvider: (prefix: string) => string | undefined,
	mode: "exact" | "cli",
): { provider: string; modelText: string } | undefined {
	for (let slash = text.lastIndexOf("/"); slash > 0; slash = text.lastIndexOf("/", slash - 1)) {
		const prefix = text.slice(0, slash);
		const suffix = text.slice(slash + 1);
		const modelText = mode === "cli" ? suffix.trim() : suffix;
		if (!modelText) continue;
		const provider = resolveProvider(mode === "cli" ? prefix.trim().toLowerCase() : prefix);
		if (provider) return { provider, modelText };
	}
	return undefined;
}
