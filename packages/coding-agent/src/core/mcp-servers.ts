/**
 * MCP server configuration and the servers extensions register with `pi.registerMcpServer()`.
 *
 * The core only validates and stores registrations. The MCP extension (built in, or another
 * extension that handles `mcp_servers_change`) connects them next to the servers from `mcp.json`.
 */

import {
	type McpHttpServerConfig as BaseHttpConfig,
	type McpOAuthConfig as BaseOAuthConfig,
	type McpStdioServerConfig as BaseStdioConfig,
	validateMcpServerConfig as validateServer,
} from "@earendil-works/pi-mcp";

export { mcpNamespace } from "@earendil-works/pi-mcp";

/** How MCP tools enter model declarations. Legacy exposure strings normalize to deferred. */
export type McpExposure = "deferred" | "direct" | "hidden";
const MCP_EXPOSURES: readonly string[] = ["deferred", "direct", "hidden"] satisfies McpExposure[];
const MCP_EXPOSURE_ALIASES: Readonly<Record<string, McpExposure>> = {
	codemode: "deferred",
	"codemode-deferred": "deferred",
};

interface McpExposureFields {
	/** Default: `deferred`. */
	exposure?: McpExposure;
	/** Exact names take precedence over patterns; among patterns the first match wins. */
	toolExposure?: Record<string, McpExposure>;
}

export type McpStdioServerConfig = BaseStdioConfig & McpExposureFields;
export type McpOAuthConfig = Omit<BaseOAuthConfig, "clientRegistration">;
export interface McpHttpServerConfig extends Omit<BaseHttpConfig, "oauth">, McpExposureFields {
	oauth?: McpOAuthConfig;
}
export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isExposure(value: unknown): value is McpExposure {
	return typeof value === "string" && MCP_EXPOSURES.includes(value);
}

/** The exposure an alias stands for; other values are returned unchanged. */
function resolveExposureAlias(value: unknown): unknown {
	return typeof value === "string" ? (MCP_EXPOSURE_ALIASES[value] ?? value) : value;
}

/** A copy of the server entry with exposure aliases replaced by their current names. */
function resolveExposureAliases(value: Record<string, unknown>): Record<string, unknown> {
	const { exposure, toolExposure } = value;
	const resolved: Record<string, unknown> = { ...value };
	if (exposure !== undefined) resolved.exposure = resolveExposureAlias(exposure);
	if (isRecord(toolExposure)) {
		resolved.toolExposure = Object.fromEntries(
			Object.entries(toolExposure).map(([tool, entry]) => [tool, resolveExposureAlias(entry)]),
		);
	}
	return resolved;
}

function toolPatternRegExp(pattern: string): RegExp {
	const source = pattern
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");
	return new RegExp(`^${source}$`);
}

/** Exposure of one tool of a server: its `toolExposure` entry, else the server's `exposure`. */
export function getMcpToolExposure(config: McpServerConfig, toolName: string): McpExposure {
	const overrides = config.toolExposure ?? {};
	const exact = overrides[toolName];
	if (exact !== undefined) return exact;
	for (const [pattern, exposure] of Object.entries(overrides)) {
		if (pattern.includes("*") && toolPatternRegExp(pattern).test(toolName)) return exposure;
	}
	return config.exposure ?? "deferred";
}

function checkExposure({ exposure, toolExposure }: Record<string, unknown>): string | undefined {
	const exposures = MCP_EXPOSURES.map((value) => `"${value}"`).join(", ");
	if (exposure !== undefined && !isExposure(exposure)) return `exposure must be one of ${exposures}`;
	if (toolExposure !== undefined) {
		if (!isRecord(toolExposure)) return "toolExposure must map tool names to exposures";
		for (const [tool, value] of Object.entries(toolExposure)) {
			if (!isExposure(value)) return `toolExposure "${tool}" must be one of ${exposures}`;
		}
	}
	return undefined;
}

/** Only OAuth and Authorization headers are supported; callers cannot choose the registration policy. */
function checkHttpAuth({ auth, oauth }: Record<string, unknown>): string | undefined {
	if (auth !== undefined) return "auth.provider is not supported; use OAuth or an Authorization header";
	if (isRecord(oauth) && oauth.clientRegistration !== undefined) return "oauth.clientRegistration is not supported";
	return undefined;
}

/** Validate the shared transport shape and nek-specific fields; never mutate the caller's config. */
export function validateMcpServerConfig(name: string, raw: unknown): McpServerConfig | string {
	const result = validateServer(name, isRecord(raw) ? resolveExposureAliases(raw) : raw, {
		checkFields: checkExposure,
		checkHttpAuth,
	});
	return result.kind === "invalid" ? result.error : (result.config as McpServerConfig);
}

/** A server an extension registered with `pi.registerMcpServer()`. */
export interface RegisteredMcpServer {
	name: string;
	config: McpServerConfig;
	/** Path of the extension that registered the server. */
	extensionPath: string;
}

/** Servers registered by the extensions of one runtime. */
export class McpServerRegistry {
	private readonly servers = new Map<string, RegisteredMcpServer>();
	private changeListener: (() => void) | undefined;

	/** Register or replace a server. The caller checks ownership. */
	register(server: RegisteredMcpServer): void {
		this.servers.set(server.name, server);
		this.changeListener?.();
	}

	/** Remove a server registered by `extensionPath`. Servers of other extensions are left alone. */
	unregister(name: string, extensionPath: string): void {
		if (this.servers.get(name)?.extensionPath !== extensionPath) return;
		this.servers.delete(name);
		this.changeListener?.();
	}

	get(name: string): RegisteredMcpServer | undefined {
		return this.servers.get(name);
	}

	/** Copies of the registered servers, in registration order. */
	list(): RegisteredMcpServer[] {
		return [...this.servers.values()].map((server) => ({ ...server, config: structuredClone(server.config) }));
	}

	/** Called after every change. The runner sets it when it binds, to emit `mcp_servers_change`. */
	setChangeListener(listener: (() => void) | undefined): void {
		this.changeListener = listener;
	}
}
