/**
 * Load-time check that the host still exports every internal this extension
 * calls. The extension reaches into omp internals (Gemini message conversion,
 * the OAuth callback server, variant collapsing, error classes); a host where
 * one moved or was renamed must get a clear log line and no provider, not a
 * half-working one. Namespace imports never fail on a missing name, so each
 * symbol is checked explicitly. A name that survives with another contract
 * (`prepareAnthropicImageContext` returned the context itself before omp
 * 19.7.0) is not caught by name, so hosts older than `MIN_OMP_VERSION` are
 * refused by version.
 */
import * as omptype from "@oh-my-pi/omptype";
import * as dialect from "@oh-my-pi/pi-ai/dialect";
import * as aiError from "@oh-my-pi/pi-ai/error";
import * as callbackServer from "@oh-my-pi/pi-ai/oauth/callback-server";
import * as anthropicImages from "@oh-my-pi/pi-ai/providers/anthropic-images";
import * as googleShared from "@oh-my-pi/pi-ai/providers/google-shared";
import * as transformMessages from "@oh-my-pi/pi-ai/providers/transform-messages";
import * as providerRegistry from "@oh-my-pi/pi-ai/registry";
import * as transcription from "@oh-my-pi/pi-ai/transcription";
import * as abort from "@oh-my-pi/pi-ai/utils/abort";
import * as eventStream from "@oh-my-pi/pi-ai/utils/event-stream";
import * as idleIterator from "@oh-my-pi/pi-ai/utils/idle-iterator";
import * as providerResponse from "@oh-my-pi/pi-ai/utils/provider-response";
import * as schemaDereference from "@oh-my-pi/pi-ai/utils/schema/dereference";
import * as schemaDraft from "@oh-my-pi/pi-ai/utils/schema/draft";
import * as schemaEquality from "@oh-my-pi/pi-ai/utils/schema/equality";
import * as schemaMetaValidator from "@oh-my-pi/pi-ai/utils/schema/meta-validator";
import * as schemaSpill from "@oh-my-pi/pi-ai/utils/schema/spill";
import * as schemaStamps from "@oh-my-pi/pi-ai/utils/schema/stamps";
import * as schemaTypes from "@oh-my-pi/pi-ai/utils/schema/types";
import * as schemaWire from "@oh-my-pi/pi-ai/utils/schema/wire";
import * as sseDebug from "@oh-my-pi/pi-ai/utils/sse-debug";
import * as catalogBuild from "@oh-my-pi/pi-catalog/build";
import * as collapse from "@oh-my-pi/pi-catalog/compat/collapse";
import * as revision from "@oh-my-pi/pi-catalog/compat/revision";
import * as taxonomy from "@oh-my-pi/pi-catalog/compat/taxonomy";
import * as catalogModels from "@oh-my-pi/pi-catalog/models";
import * as modelThinking from "@oh-my-pi/pi-catalog/model-thinking";
import * as modelRegistry from "@oh-my-pi/pi-coding-agent/config/model-registry";
import * as searchUtils from "@oh-my-pi/pi-coding-agent/web/search/providers/utils";
import * as searchQuery from "@oh-my-pi/pi-coding-agent/web/search/query";
import * as searchTypes from "@oh-my-pi/pi-coding-agent/web/search/types";
import * as piUtils from "@oh-my-pi/pi-utils";
import { MIN_OMP_VERSION } from "./constants";
import { hostRoot } from "./host-root";

export type HostRequirement = readonly [specifier: string, module: object, names: readonly string[]];

export const HOST_REQUIREMENTS: readonly HostRequirement[] = [
	["@oh-my-pi/omptype", omptype, ["type", "parseLocalRefPointer"]],
	["@oh-my-pi/pi-ai", hostRoot, ["mapGoogleToolChoice", "standardEffort", "withAuth"]],
	["@oh-my-pi/pi-ai/dialect", dialect, ["ThinkingInbandScanner"]],
	[
		"@oh-my-pi/pi-ai/error",
		aiError,
		[
			"AbortError",
			"ConfigurationError",
			"GoogleApiError",
			"LoginCancelledError",
			"OAuthError",
			"ProviderResponseError",
			"StreamTimeoutError",
			"ValidationError",
			"classify",
			"finalize",
			"is",
			"isModelScopedLimit",
			"isTransientStatus",
			"markModelScopedLimit",
			"retriable",
			"Flag",
		],
	],
	["@oh-my-pi/pi-ai/oauth/callback-server", callbackServer, ["OAuthCallbackFlow"]],
	["@oh-my-pi/pi-ai/providers/anthropic-images", anthropicImages, ["prepareAnthropicImageContext"]],
	[
		"@oh-my-pi/pi-ai/providers/google-shared",
		googleShared,
		[
			"CONTINUATION_MAX_ATTEMPTS",
			"EMPTY_STREAM_BASE_DELAY_MS",
			"MAX_EMPTY_STREAM_RETRIES",
			"convertMessages",
			"followGoogleContinuations",
			"googleStreamRequestId",
			"hasMeaningfulGoogleContent",
			"isThinkingPart",
			"isValidThoughtSignature",
			"mapGoogleUsage",
			"mapToolChoice",
			"nextToolCallId",
			"pushBlockEndEvent",
			"pushToolCallEvents",
			"retainThoughtSignature",
			"startTextOrThinkingBlock",
		],
	],
	["@oh-my-pi/pi-ai/providers/transform-messages", transformMessages, ["redactSensitiveCredentials"]],
	["@oh-my-pi/pi-ai/registry", providerRegistry, ["getProviderDefinition"]],
	["@oh-my-pi/pi-ai/transcription", transcription, ["TranscriptionApiError"]],
	["@oh-my-pi/pi-ai/utils/abort", abort, ["raceWithSignal"]],
	["@oh-my-pi/pi-ai/utils/event-stream", eventStream, ["AssistantMessageEventStream"]],
	["@oh-my-pi/pi-ai/utils/idle-iterator", idleIterator, ["armPreResponseTimeout", "getStreamFirstEventTimeoutMs", "iterateWithIdleTimeout"]],
	["@oh-my-pi/pi-ai/utils/provider-response", providerResponse, ["notifyProviderResponse"]],
	["@oh-my-pi/pi-ai/utils/schema/dereference", schemaDereference, ["dereferenceJsonSchema"]],
	["@oh-my-pi/pi-ai/utils/schema/draft", schemaDraft, ["upgradeJsonSchemaTo202012"]],
	["@oh-my-pi/pi-ai/utils/schema/equality", schemaEquality, ["areJsonValuesEqual", "mergeCompatibleEnumSchemas", "mergePropertySchemas"]],
	["@oh-my-pi/pi-ai/utils/schema/meta-validator", schemaMetaValidator, ["isValidJsonSchema"]],
	["@oh-my-pi/pi-ai/utils/schema/spill", schemaSpill, ["spillToDescription"]],
	["@oh-my-pi/pi-ai/utils/schema/stamps", schemaStamps, ["enter", "epochNext", "exit", "once", "stamp"]],
	["@oh-my-pi/pi-ai/utils/schema/types", schemaTypes, ["isJsonObject", "isJsonObjectEmpty"]],
	["@oh-my-pi/pi-ai/utils/schema/wire", schemaWire, ["toolWireSchema"]],
	["@oh-my-pi/pi-ai/utils/sse-debug", sseDebug, ["rawSseEvent"]],
	["@oh-my-pi/pi-catalog/build", catalogBuild, ["buildModel"]],
	["@oh-my-pi/pi-catalog/compat/collapse", collapse, ["collapseVariants"]],
	["@oh-my-pi/pi-catalog/compat/revision", revision, ["compareRevision", "parseRevision", "revisionSatisfies"]],
	["@oh-my-pi/pi-catalog/compat/taxonomy", taxonomy, ["classifyModel"]],
	["@oh-my-pi/pi-catalog/models", catalogModels, ["calculateCost", "getBundledModel"]],
	[
		"@oh-my-pi/pi-catalog/model-thinking",
		modelThinking,
		["GOOGLE_THINKING_BUDGETS", "defaultSupportedEffort", "mapEffortToGoogleThinkingLevel", "requireSupportedEffort", "resolveWireModelId"],
	],
	["@oh-my-pi/pi-coding-agent/config/model-registry", modelRegistry, ["ModelRegistry"]],
	[
		"@oh-my-pi/pi-coding-agent/web/search/providers/utils",
		searchUtils,
		["classifyProviderHttpError", "searchReasoningEffort", "withHardTimeout"],
	],
	["@oh-my-pi/pi-coding-agent/web/search/query", searchQuery, ["GOOGLE_QUERY_SYNTAX", "formatQuery", "parseSearchQuery"]],
	["@oh-my-pi/pi-coding-agent/web/search/types", searchTypes, ["SearchProviderError"]],
	[
		"@oh-my-pi/pi-utils",
		piUtils,
		["extractHttpStatusFromError", "extractRetryHint", "fetchWithRetry", "getAgentDir", "logger", "readSseJson", "readSseJsonOrText"],
	],
];

/** `module#name` of every required export the host lacks. */
export function missingHostExports(requirements: readonly HostRequirement[] = HOST_REQUIREMENTS): string[] {
	const missing: string[] = [];
	for (const [specifier, module, names] of requirements) {
		for (const name of names) {
			if (Reflect.get(module, name) === undefined) missing.push(`${specifier}#${name}`);
		}
	}
	return missing;
}

/** The host's omp version when it predates {@link MIN_OMP_VERSION}; undefined on a supported host. */
export function hostBelowFloor(version: string = piUtils.VERSION): string | undefined {
	return Bun.semver.order(version, MIN_OMP_VERSION) < 0 ? version : undefined;
}
