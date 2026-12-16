/** Immutable, credential-blind models.json snapshot. */

import { readFile } from "node:fs/promises";
import { openObject, stringLiteral, stringRecord } from "@earendil-works/pi-ai/utils/schema-builders";
import { arr, bool, compile, int, nul, num, opt, type Static, str, union, unknown } from "@earendil-works/pi-schema";
import { stripJsonComments } from "../utils/json.ts";
import { normalizePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";

const PercentileCutoffsSchema = openObject({
	p50: opt(num()),
	p75: opt(num()),
	p90: opt(num()),
	p99: opt(num()),
});

const OpenRouterRoutingSchema = openObject({
	allow_fallbacks: opt(bool()),
	require_parameters: opt(bool()),
	data_collection: opt(union([stringLiteral("deny"), stringLiteral("allow")])),
	zdr: opt(bool()),
	enforce_distillable_text: opt(bool()),
	order: opt(arr(str())),
	only: opt(arr(str())),
	ignore: opt(arr(str())),
	quantizations: opt(arr(str())),
	sort: opt(
		union([
			str(),
			openObject({
				by: opt(str()),
				partition: opt(union([str(), nul()])),
			}),
		]),
	),
	max_price: opt(
		openObject({
			prompt: opt(union([num(), str()])),
			completion: opt(union([num(), str()])),
			image: opt(union([num(), str()])),
			audio: opt(union([num(), str()])),
			request: opt(union([num(), str()])),
		}),
	),
	preferred_min_throughput: opt(union([num(), PercentileCutoffsSchema])),
	preferred_max_latency: opt(union([num(), PercentileCutoffsSchema])),
});

const VercelGatewayRoutingSchema = openObject({
	only: opt(arr(str())),
	order: opt(arr(str())),
});

const ThinkingLevelMapValueSchema = union([str(), nul()]);
const ThinkingLevelMapSchema = openObject({
	off: opt(ThinkingLevelMapValueSchema),
	minimal: opt(ThinkingLevelMapValueSchema),
	low: opt(ThinkingLevelMapValueSchema),
	medium: opt(ThinkingLevelMapValueSchema),
	high: opt(ThinkingLevelMapValueSchema),
	xhigh: opt(ThinkingLevelMapValueSchema),
	max: opt(ThinkingLevelMapValueSchema),
});

const SamplingParamsSchema = stringRecord(unknown());
const SamplingParamsByThinkingLevelSchema = openObject({
	off: opt(SamplingParamsSchema),
	minimal: opt(SamplingParamsSchema),
	low: opt(SamplingParamsSchema),
	medium: opt(SamplingParamsSchema),
	high: opt(SamplingParamsSchema),
	xhigh: opt(SamplingParamsSchema),
	max: opt(SamplingParamsSchema),
});

const ChatTemplateKwargScalarSchema = union([str(), num(), bool(), nul()]);
const ChatTemplateKwargVariableSchema = openObject({
	$var: union([stringLiteral("thinking.enabled"), stringLiteral("thinking.effort")]),
	omitWhenOff: opt(bool()),
});
const ChatTemplateKwargSchema = union([ChatTemplateKwargScalarSchema, ChatTemplateKwargVariableSchema]);

const OpenAICompletionsCompatSchema = openObject({
	supportsFastMode: opt(bool()),
	supportsStore: opt(bool()),
	supportsDeveloperRole: opt(bool()),
	supportsReasoningEffort: opt(bool()),
	supportsUsageInStreaming: opt(bool()),
	supportsFinishReason: opt(bool()),
	maxTokensField: opt(union([stringLiteral("max_completion_tokens"), stringLiteral("max_tokens")])),
	requiresToolResultName: opt(bool()),
	requiresAssistantAfterToolResult: opt(bool()),
	requiresToolsWithToolHistory: opt(bool()),
	requiresThinkingAsText: opt(bool()),
	requiresReasoningContentOnAssistantMessages: opt(bool()),
	thinkingFormat: opt(
		union([
			stringLiteral("openai"),
			stringLiteral("openrouter"),
			stringLiteral("together"),
			stringLiteral("baseten"),
			stringLiteral("deepseek"),
			stringLiteral("zai"),
			stringLiteral("qwen"),
			stringLiteral("chat-template"),
			stringLiteral("qwen-chat-template"),
			stringLiteral("string-thinking"),
			stringLiteral("ant-ling"),
		]),
	),
	chatTemplateKwargs: opt(stringRecord(ChatTemplateKwargSchema)),
	chatTemplateArgs: opt(stringRecord(ChatTemplateKwargSchema)),
	cacheControlFormat: opt(stringLiteral("anthropic")),
	openRouterRouting: opt(OpenRouterRoutingSchema),
	vercelGatewayRouting: opt(VercelGatewayRoutingSchema),
	supportsOpenAIGrammarTools: opt(bool()),
	supportsStrictMode: opt(bool()),
	sendSessionAffinityHeaders: opt(bool()),
	sessionAffinityFormat: opt(
		union([stringLiteral("openai"), stringLiteral("openai-nosession"), stringLiteral("openrouter")]),
	),
	supportsLongCacheRetention: opt(bool()),
	vllmPriority: opt(num()),
});

const OpenAIResponsesCompatSchema = openObject({
	supportsFastMode: opt(bool()),
	supportsDeveloperRole: opt(bool()),
	sessionAffinityFormat: opt(
		union([stringLiteral("openai"), stringLiteral("openai-nosession"), stringLiteral("openrouter")]),
	),
	supportsLongCacheRetention: opt(bool()),
	supportsStrictMode: opt(bool()),
	supportsStrictParameter: opt(bool()),
	supportsOpenAIGrammarTools: opt(bool()),
	supportsMaxOutputTokens: opt(bool()),
});

const ModelCostRatesSchema = {
	input: num(),
	output: num(),
	cacheRead: num(),
	cacheWrite: num(),
};
const ModelCostTierSchema = openObject({
	inputTokensAbove: num(),
	...ModelCostRatesSchema,
});
const ModelCostSchema = openObject({
	...ModelCostRatesSchema,
	tiers: opt(arr(ModelCostTierSchema)),
});
const ModelPromptCacheSchema = openObject({
	short: opt(num({ exclusiveMinimum: 0 })),
	long: opt(num({ exclusiveMinimum: 0 })),
});
const ImageResizeSchema = openObject({
	maxWidth: opt(int({ minimum: 1 })),
	maxHeight: opt(int({ minimum: 1 })),
	maxBytes: opt(int({ minimum: 1 })),
	jpegQuality: opt(int({ minimum: 1, maximum: 100 })),
});
const ModelInputLimitsSchema = openObject({
	maxRequestBytes: opt(int({ minimum: 1 })),
	images: opt(
		openObject({
			resize: opt(ImageResizeSchema),
			maxPerMessage: opt(int({ minimum: 1 })),
			maxPerRequest: opt(int({ minimum: 1 })),
		}),
	),
});

const AnthropicMessagesCompatSchema = openObject({
	supportsFastMode: opt(bool()),
	supportsEagerToolInputStreaming: opt(bool()),
	supportsLongCacheRetention: opt(bool()),
	sendSessionAffinityHeaders: opt(bool()),
	supportsCacheControlOnTools: opt(bool()),
	supportsTemperature: opt(bool()),
	forceAdaptiveThinking: opt(bool()),
	allowEmptySignature: opt(bool()),
	supportsStrictTools: opt(bool()),
	supportsMidConvoEffort: opt(bool()),
	allowedFallbackModels: opt(
		arr(
			openObject({
				provider: str({ minLength: 1 }),
				model: str({ minLength: 1 }),
				cost: ModelCostSchema,
			}),
			{ maxItems: 3 },
		),
	),
});

const ProviderCompatSchema = union([
	OpenAICompletionsCompatSchema,
	OpenAIResponsesCompatSchema,
	AnthropicMessagesCompatSchema,
]);

const ModelDefinitionSchema = openObject({
	id: str({ minLength: 1 }),
	name: opt(str({ minLength: 1 })),
	api: opt(str({ minLength: 1 })),
	baseUrl: opt(str({ minLength: 1 })),
	reasoning: opt(bool()),
	thinkingLevelMap: opt(ThinkingLevelMapSchema),
	input: opt(arr(union([stringLiteral("text"), stringLiteral("image")]))),
	inputLimits: opt(ModelInputLimitsSchema),
	cost: opt(ModelCostSchema),
	promptCache: opt(ModelPromptCacheSchema),
	contextWindow: opt(num()),
	maxTokens: opt(num()),
	samplingParams: opt(SamplingParamsSchema),
	samplingParamsByThinkingLevel: opt(SamplingParamsByThinkingLevelSchema),
	headers: opt(stringRecord(str())),
	compat: opt(ProviderCompatSchema),
});

const ModelOverrideSchema = openObject({
	name: opt(str({ minLength: 1 })),
	reasoning: opt(bool()),
	thinkingLevelMap: opt(ThinkingLevelMapSchema),
	input: opt(arr(union([stringLiteral("text"), stringLiteral("image")]))),
	inputLimits: opt(ModelInputLimitsSchema),
	cost: opt(
		openObject({
			input: opt(num()),
			output: opt(num()),
			cacheRead: opt(num()),
			cacheWrite: opt(num()),
			tiers: opt(arr(ModelCostTierSchema)),
		}),
	),
	promptCache: opt(ModelPromptCacheSchema),
	contextWindow: opt(num()),
	maxTokens: opt(num()),
	samplingParams: opt(SamplingParamsSchema),
	samplingParamsByThinkingLevel: opt(SamplingParamsByThinkingLevelSchema),
	headers: opt(stringRecord(str())),
	compat: opt(ProviderCompatSchema),
});

const ProviderConfigSchema = openObject({
	name: opt(str({ minLength: 1 })),
	baseUrl: opt(str({ minLength: 1 })),
	apiKey: opt(str({ minLength: 1 })),
	api: opt(str({ minLength: 1 })),
	oauth: opt(stringLiteral("radius")),
	headers: opt(stringRecord(str())),
	compat: opt(ProviderCompatSchema),
	authHeader: opt(bool()),
	models: opt(arr(ModelDefinitionSchema)),
	modelOverrides: opt(stringRecord(ModelOverrideSchema)),
});

const ModelsConfigSchema = openObject({
	providers: stringRecord(ProviderConfigSchema),
});
const validateModelsConfig = compile(ModelsConfigSchema);

export type ModelsJsonModel = Static<typeof ModelDefinitionSchema>;
export type ModelsJsonModelOverride = Static<typeof ModelOverrideSchema>;
export type ModelsJsonProvider = Static<typeof ProviderConfigSchema>;
type ModelsJson = Static<typeof ModelsConfigSchema>;

function formatValidationPath(pointer: string): string {
	if (!pointer) return "root";
	return pointer
		.slice(1)
		.split("/")
		.map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"))
		.join(".");
}

function deepFreeze<T>(value: T): T {
	if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
	for (const child of Object.values(value)) deepFreeze(child);
	return Object.freeze(value);
}

/** One immutable load of models.json. */
export class ModelConfig {
	private readonly providers: ReadonlyMap<string, ModelsJsonProvider>;
	private readonly error: string | undefined;

	private constructor(providers: ReadonlyMap<string, ModelsJsonProvider>, error?: string) {
		this.providers = providers;
		this.error = error;
	}

	static async load(modelsJsonPath: string | undefined): Promise<ModelConfig> {
		if (!modelsJsonPath) return new ModelConfig(new Map());
		const path = normalizePath(modelsJsonPath);
		let content: string;
		try {
			content = await readFile(path, "utf-8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return new ModelConfig(new Map());
			return new ModelConfig(
				new Map(),
				`Failed to load models.json: ${error instanceof Error ? error.message : error}\n\nFile: ${path}`,
			);
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(stripJsonComments(stripBom(content)));
		} catch (error) {
			return new ModelConfig(
				new Map(),
				`Failed to parse models.json: ${error instanceof Error ? error.message : error}\n\nFile: ${path}`,
			);
		}

		if (!validateModelsConfig.check(parsed)) {
			const errors =
				validateModelsConfig
					.errors(parsed)
					.map((error) => `  - ${formatValidationPath(error.path)}: ${error.message}`)
					.join("\n") || "Unknown schema error";
			return new ModelConfig(new Map(), `Invalid models.json schema:\n${errors}\n\nFile: ${path}`);
		}

		const config = parsed as ModelsJson;
		const providers = new Map<string, ModelsJsonProvider>();
		for (const [providerId, provider] of Object.entries(config.providers)) {
			providers.set(providerId, deepFreeze(structuredClone(provider)));
		}
		return new ModelConfig(providers);
	}

	getProvider(providerId: string): ModelsJsonProvider | undefined {
		return this.providers.get(providerId);
	}

	getProviderIds(): readonly string[] {
		return [...this.providers.keys()];
	}

	getError(): string | undefined {
		return this.error;
	}
}
