/**
 * Cloud Code Assist chat transport for google-antigravity. Envelope identity
 * per serving account, the single daily Cloud Code Assist host, native client
 * headers, thinking config, Claude-on-CCA handling,
 * SSE parsing with long-generation continuations, empty-stream replay, the
 * forced-tool directive, and abort. Every Cloud Code Assist failure status goes
 * through {@link ccaError}, which keeps an unattributed 429 on the account that
 * received it and trips the provider cooldown.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { scheduler } from "node:timers/promises";
import { type InbandScanEvent, ThinkingInbandScanner } from "@oh-my-pi/pi-ai/dialect";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { prepareAnthropicImageContext } from "@oh-my-pi/pi-ai/providers/anthropic-images";
import type { Content, FunctionCallingConfigMode, ThinkingConfig } from "@oh-my-pi/pi-ai/providers/google-shared";
import {
	CONTINUATION_MAX_ATTEMPTS,
	convertMessages,
	EMPTY_STREAM_BASE_DELAY_MS,
	followGoogleContinuations,
	googleStreamRequestId,
	type GoogleThinkingLevel,
	hasMeaningfulGoogleContent,
	isThinkingPart,
	isValidThoughtSignature,
	MAX_EMPTY_STREAM_RETRIES,
	mapGoogleUsage,
	mapToolChoice,
	nextToolCallId,
	pushToolCallEvents,
	retainThoughtSignature,
} from "@oh-my-pi/pi-ai/providers/google-shared";
import { applyInferenceHeaders } from "@oh-my-pi/pi-ai/providers/inference-headers";
import { redactSensitiveCredentials } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type {
	Api,
	AssistantMessage,
	Context,
	Model,
	ProviderSessionState,
	StreamOptions,
	TextContent,
	Tool,
	ToolCall,
} from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { RawHttpRequestDump } from "@oh-my-pi/pi-ai/utils/http-inspector";
import {
	armPreResponseTimeout,
	getStreamFirstEventTimeoutMs,
	iterateWithIdleTimeout,
} from "@oh-my-pi/pi-ai/utils/idle-iterator";
import { notifyProviderResponse } from "@oh-my-pi/pi-ai/utils/provider-response";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema/wire";
import { rawSseEvent } from "@oh-my-pi/pi-ai/utils/sse-debug";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { fetchWithRetry, readSseJson, type SseEventObserver } from "@oh-my-pi/pi-utils";
import forcedToolDirective from "../../prompts/forced-tool.md" with { type: "text" };
import {
	type AntigravityModelWireProfile,
	encodeAntigravityServiceTierHeader,
	ensureAntigravityVersion,
	getAntigravityHeaders,
	getAntigravityEnvelopeUserAgent,
	getAntigravityModelWireProfile,
	getAntigravityTrajectorySource,
	newAntigravityTraceId,
	sendsCorrelationHeaders,
} from "../client-identity";
import {
	ANTIGRAVITY_DAILY_ENDPOINT,
	PROVIDER_ID,
} from "../constants";
import { providerCooldowns } from "../cooldown";
import { antigravityAccountKey, parseAntigravityCredentials } from "../credentials";
import { cloudCodeAssistError, isUnattributedAntigravity429 } from "../errors";
import { googleFetch } from "../google-http";
import { isTierVariantWireId, type ModelTraits, modelTraits } from "../models/catalog";
import { accountProfiles, routingFor, sharedProfiles } from "../models/wire-state";
import { scrubDescriptions, scrubMessages, scrubSystemBlock } from "../prompt-hygiene";
import { moveSystemContext, reportSystemContextMove } from "../system-context";
import { extractGoogleValidationUrl, formatGoogleValidationRequiredMessage } from "../validation";
import { normalizeSchemaForCCA, normalizeSchemaForGoogle } from "./schema/normalize";
import { GoogleTextBlocks } from "./text-blocks";

export type { GoogleThinkingLevel };

// Retry configuration
const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;
const DEFAULT_FIRST_EVENT_TIMEOUT_MS = 300_000;
const FIRST_EVENT_TIMEOUT_ERROR = "Cloud Code Assist stream timed out while waiting for the first event";
const RATE_LIMIT_BUDGET_MS = 5 * 60 * 1000;
const CLAUDE_THINKING_BETA_HEADER = "interleaved-thinking-2025-05-14";
const UNATTRIBUTED_COOLDOWN_REASON = "Cloud Code Assist refused a request without naming a quota";

/**
 * The one constructor for a Cloud Code Assist failure status. An unattributed
 * 429 trips the provider-wide cooldown and becomes a terminal refusal; see
 * {@link cloudCodeAssistError}.
 */
function ccaError(status: number, headers: Headers | undefined, body: string, message: string): Error {
	return cloudCodeAssistError(PROVIDER_ID, status, headers, body, message, () => {
		const until = providerCooldowns.trip(PROVIDER_ID, UNATTRIBUTED_COOLDOWN_REASON);
		return until === undefined
			? undefined
			: `${PROVIDER_ID} requests are paused on every account until ${new Date(until).toISOString()}.`;
	});
}

/** Case-insensitive header set: a caller header replaces any differently-cased copy. */
function setHeader(headers: Record<string, string>, name: string, value: string): void {
	const lower = name.toLowerCase();
	for (const key of Object.keys(headers)) {
		if (key !== name && key.toLowerCase() === lower) delete headers[key];
	}
	headers[name] = value;
}

function normalizeSystemPrompts(systemPrompt: readonly string[] | string | undefined | null): string[] {
	if (systemPrompt === undefined || systemPrompt === null) return [];
	const prompts = typeof systemPrompt === "string" ? [systemPrompt] : systemPrompt;
	return prompts
		.map(prompt => redactSensitiveCredentials(prompt.toWellFormed()))
		.filter(prompt => prompt.trim().length > 0);
}

/**
 * The model as the shared Gemini message converter reads it: the wire compat
 * resolved for this id (the host builds none for an
 * extension api). The api and id stay the model's own so replay matching of
 * earlier turns is unchanged.
 */
function googleWireModel(model: Model<Api>, traits: ModelTraits): Model<"google-generative-ai"> {
	const compat = {
		...model.compat,
		supportsFunctionPartId: traits.supportsFunctionPartId,
		requiresSkipThoughtSignature: false,
		requiresSkipThoughtSignatureOnFirstFunctionCall: traits.requiresSkipThoughtSignatureOnFirstFunctionCall,
		multimodalFunctionResponse: traits.multimodalFunctionResponse,
		base64SkipThoughtSignature: false,
		stripImageInput: false,
	};
	// Structural view for the converter; only `compat` differs from the host's model.
	const wireModel = { ...model, compat } as unknown as Model<"google-generative-ai">;
	return wireModel;
}

/** The host model with the Claude image contract set, so `prepareAnthropicImageContext` clamps images. */
function withImageContract(model: Model<Api>, traits: ModelTraits): Parameters<typeof prepareAnthropicImageContext>[1] {
	const contracted = {
		...model,
		compat: { ...model.compat, maxImageDimension: traits.maxImageDimension, maxImagePayloadBytes: traits.maxImagePayloadBytes },
	} as unknown as Parameters<typeof prepareAnthropicImageContext>[1];
	return contracted;
}

/**
 * Claude behind Cloud Code Assist rejects thinking it cannot verify: replayed
 * thinking without a valid signature from this same model is dropped.
 */
function withoutUnsignedThinking(context: Context, model: Model<Api>, traits: ModelTraits): Context {
	if (!traits.dropUnsignedThinking) return context;
	let changed = false;
	const messages = context.messages.map(message => {
		if (message.role !== "assistant") return message;
		const sameModel = message.provider === model.provider && message.model === model.id;
		const content = message.content.filter(
			block => block.type !== "thinking" || (sameModel && isValidThoughtSignature(block.thinkingSignature)),
		);
		if (content.length === message.content.length) return message;
		changed = true;
		return { ...message, content };
	});
	return changed ? { ...context, messages } : context;
}

/** The conversation with the fingerprint wording removed from its text (a request-only copy). */
function withScrubbedHistory(context: Context): Context {
	const messages = scrubMessages(context.messages);
	return messages === context.messages ? context : { ...context, messages };
}

/**
 * Tools as Gemini function declarations. Claude on Cloud Code Assist needs the
 * legacy `parameters` field (the API translates it into Anthropic's
 * `input_schema`), sanitized of keywords the bridge rejects.
 */
function convertTools(tools: Tool[], traits: ModelTraits): { functionDeclarations: Record<string, unknown>[] }[] | undefined {
	if (tools.length === 0) return undefined;
	return [
		{
			functionDeclarations: tools.map(tool => ({
				name: tool.name,
				description: tool.description || "",
				...(traits.legacyParametersSchema
					? { parameters: normalizeSchemaForCCA(toolWireSchema(tool)) }
					: { parametersJsonSchema: normalizeSchemaForGoogle(toolWireSchema(tool)) }),
			})),
		},
	];
}

function isPlanningLeakPrefix(text: string): boolean {
	const trimmed = text.trimStart();
	if (!trimmed.startsWith("{")) {
		return false;
	}
	const afterBrace = trimmed.slice(1).trimStart();
	if (afterBrace === "") {
		return trimmed.length <= 100;
	}
	if (afterBrace[0] !== '"') {
		return false;
	}
	const nextQuoteIndex = afterBrace.indexOf('"', 1);
	if (nextQuoteIndex === -1) {
		const keyPrefix = afterBrace.slice(1);
		return "thought".startsWith(keyPrefix) && trimmed.length <= 100;
	}
	const key = afterBrace.slice(1, nextQuoteIndex);
	if (key !== "thought") {
		return false;
	}
	const afterKey = afterBrace.slice(nextQuoteIndex + 1).trimStart();
	if (afterKey === "") {
		return trimmed.length <= 100;
	}
	if (afterKey[0] !== ":") {
		return false;
	}
	return true;
}

type BufferedPlanningResult =
	| { kind: "incomplete" }
	| { kind: "plain"; visibleText: string }
	| { kind: "leak"; visibleText: string };

function isPlanningLeakObject(parsed: unknown, toolNames: Set<string>): boolean {
	if (!parsed || typeof parsed !== "object") return false;
	const record = parsed as Record<string, unknown>;
	const hasThought = typeof record.thought === "string";
	const isOmpTool = typeof record.call === "string" && toolNames.has(record.call);
	const hasToolSignature =
		"_i" in record || "paths" in record || "command" in record || ("path" in record && "content" in record);
	return hasThought || isOmpTool || hasToolSignature;
}

function splitLeadingJsonObject(text: string): { prefixLength: number; jsonText: string; rest: string } | undefined {
	const prefixLength = text.length - text.trimStart().length;
	const trimmed = text.slice(prefixLength);
	if (!trimmed.startsWith("{")) return undefined;

	let depth = 0;
	let inString = false;
	let escaped = false;

	for (let index = 0; index < trimmed.length; index += 1) {
		const ch = trimmed[index];
		if (inString) {
			if (escaped) {
				escaped = false;
				continue;
			}
			if (ch === "\\") {
				escaped = true;
				continue;
			}
			if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			continue;
		}
		if (ch === "{") {
			depth += 1;
			continue;
		}
		if (ch !== "}") continue;
		depth -= 1;
		if (depth !== 0) continue;

		const jsonText = trimmed.slice(0, index + 1);
		return {
			prefixLength: prefixLength + index + 1,
			jsonText,
			rest: trimmed.slice(index + 1),
		};
	}

	return undefined;
}

function splitLeadingJsonObjectIgnoringQuotes(
	text: string,
): { prefixLength: number; jsonText: string; rest: string } | undefined {
	const prefixLength = text.length - text.trimStart().length;
	const trimmed = text.slice(prefixLength);
	if (!trimmed.startsWith("{")) return undefined;

	let depth = 0;
	for (let index = 0; index < trimmed.length; index += 1) {
		const ch = trimmed[index];
		if (ch === "{") {
			depth += 1;
		} else if (ch === "}") {
			depth -= 1;
			if (depth === 0) {
				return {
					prefixLength: prefixLength + index + 1,
					jsonText: trimmed.slice(0, index + 1),
					rest: trimmed.slice(index + 1),
				};
			}
		}
	}
	return undefined;
}

function consumePlanningBuffer(text: string, toolNames: Set<string>, isFinal = false): BufferedPlanningResult {
	if (!isPlanningLeakPrefix(text)) {
		return { kind: "plain", visibleText: text };
	}

	// Try standard brace-balanced slicing first (respecting quotes and escapes)
	let leading = splitLeadingJsonObject(text);

	// If standard parsing fails (e.g. due to unescaped quotes), fall back to quote-ignoring brace-balanced slicing
	if (!leading) {
		leading = splitLeadingJsonObjectIgnoringQuotes(text);
	}

	if (!leading) {
		if (isFinal) {
			// At EOF, if the buffer has a leak signature but no closing brace at all, discard the whole buffer.
			const trimmed = text.trim();
			const hasThoughtKey = trimmed.includes('"thought"');
			const hasToolKey = Array.from(toolNames).some(name => trimmed.includes(`"${name}"`));
			const hasToolSignature =
				trimmed.includes('"_i"') ||
				trimmed.includes('"paths"') ||
				trimmed.includes('"command"') ||
				(trimmed.includes('"path"') && trimmed.includes('"content"'));
			if (hasThoughtKey || hasToolKey || hasToolSignature) {
				return { kind: "leak", visibleText: "" };
			}
			return { kind: "plain", visibleText: text };
		}
		return { kind: "incomplete" };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(leading.jsonText);
	} catch {
		// Fallback to substring matching if JSON parsing fails due to unescaped quotes
		const hasThoughtKey = leading.jsonText.includes('"thought"');
		const hasToolKey = Array.from(toolNames).some(name => leading.jsonText.includes(`"${name}"`));
		const hasToolSignature =
			leading.jsonText.includes('"_i"') ||
			leading.jsonText.includes('"paths"') ||
			leading.jsonText.includes('"command"') ||
			(leading.jsonText.includes('"path"') && leading.jsonText.includes('"content"'));
		const isLeak = hasThoughtKey || hasToolKey || hasToolSignature;
		if (isLeak) {
			return { kind: "leak", visibleText: leading.rest };
		}
		// Unparseable leading object is not safe to strip; release it as normal text.
		return { kind: "plain", visibleText: text };
	}

	return isPlanningLeakObject(parsed, toolNames)
		? { kind: "leak", visibleText: leading.rest }
		: { kind: "plain", visibleText: text };
}

export interface GoogleGeminiCliOptions extends StreamOptions {
	/**
	 * Tool selection mode. String forms map directly to Gemini
	 * `FunctionCallingConfigMode`. The object form forces a single named tool -
	 * `mode: "ANY"` is wire-required when `allowedFunctionNames` is set.
	 */
	toolChoice?: "auto" | "none" | "any" | { mode: "ANY"; allowedFunctionNames: [string, ...string[]] };
	/**
	 * Thinking/reasoning configuration.
	 * - Gemini 2.x models: use `budgetTokens` to set the thinking budget
	 * - Gemini 3 models (gemini-3-pro-*, gemini-3-flash-*): use `level` instead
	 *
	 * When using `streamSimple`, this is handled automatically based on the model.
	 */
	thinking?: {
		enabled: boolean;
		/** Thinking budget in tokens. Use for Gemini 2.x models. */
		budgetTokens?: number;
		/** Thinking level. Use for Gemini 3 models (LOW/HIGH for Pro, MINIMAL/LOW/MEDIUM/HIGH for Flash). */
		level?: GoogleThinkingLevel;
		/**
		 * Explicit wire suppression when `enabled` is false. Cloud Code Assist
		 * re-applies the per-id baked server default when thinkingConfig is
		 * omitted, so models with `thinking.suppressWhenOff` must send
		 * `includeThoughts: false` plus a MINIMAL level (or zero budget).
		 */
		suppress?: { level: GoogleThinkingLevel } | { budget: number };
	};
	/** Request that Cloud Code Assist omit human-readable thought summaries while still allowing internal reasoning. */
	hideThinkingSummary?: boolean;
	/**
	 * Upstream wire model id override for collapsed effort-tier variants.
	 * Serialized as `requestModelId ?? model.requestModelId ?? model.id`.
	 */
	requestModelId?: string;
	projectId?: string;
	providerSessionState?: Map<string, ProviderSessionState>;
}

/**
 * Request-envelope identity that mirrors the real Antigravity client.
 * `sessionId` is the signed-decimal session id; `agentId`/`trajectoryId` are
 * UUIDs (`agentId` doubles as `labels.cascade_id`/`root_cascade_id`);
 * `stepIndex` is the last requestId step (monotonic); `requestCount` counts
 * envelopes already built for the trajectory (`labels.request_id` suffix);
 * `lastExecutionId` is the prior response id echoed as
 * `labels.last_execution_id`.
 */
export interface AntigravityEnvelopeIdentity {
	agentId: string;
	trajectoryId: string;
	sessionId: string;
	stepIndex: number;
	requestCount: number;
	lastExecutionId?: string;
}

export interface AntigravityProviderSessionState extends ProviderSessionState, Partial<AntigravityEnvelopeIdentity> {
	/**
	 * Envelope identity per serving account key. A real client mints its
	 * cascade per app instance, so one cascade seen under two accounts links
	 * them; a credential rotation therefore starts (or resumes) the serving
	 * account's own identity. One entry per account that served the
	 * conversation. The flat {@link AntigravityEnvelopeIdentity} fields are the
	 * fallback when no account key is known (direct callers/tests).
	 */
	identities?: Map<string, AntigravityEnvelopeIdentity>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Trajectory id for a newly minted envelope identity: the native
 * `ANTIGRAVITY_TRAJECTORY_ID` override (found by static analysis of the 2.34.0
 * language server and agy 1.5.15) when it is a UUID, else a fresh one. It is a
 * debug override: the fixed value pins ONE trajectory across every serving
 * account and identity, so it links those accounts by construction.
 */
function newAntigravityTrajectoryId(): string {
	const pinned = process.env.ANTIGRAVITY_TRAJECTORY_ID;
	return pinned && UUID_PATTERN.test(pinned) ? pinned : randomUUID();
}

/**
 * The envelope identity a request served by `accountKey` uses: that account's
 * entry (minted on first use), or the flat state fields without a key.
 */
function getAntigravityEnvelopeIdentity(
	state: AntigravityProviderSessionState | undefined,
	accountKey: string | undefined,
): Partial<AntigravityEnvelopeIdentity> | undefined {
	if (!state || accountKey === undefined) return state;
	state.identities ??= new Map();
	let identity = state.identities.get(accountKey);
	if (!identity) {
		identity = {
			agentId: randomUUID(),
			trajectoryId: newAntigravityTrajectoryId(),
			sessionId: randomSignedDecimalSessionId(),
			stepIndex: 0,
			requestCount: 0,
		};
		state.identities.set(accountKey, identity);
	}
	return identity;
}

const ANTIGRAVITY_PROVIDER_SESSION_STATE_KEY = "google-antigravity-session-state";

export function getAntigravityProviderSessionState(
	providerSessionState: Map<string, ProviderSessionState> | undefined,
): AntigravityProviderSessionState | undefined {
	if (!providerSessionState) return undefined;
	let existing = providerSessionState.get(ANTIGRAVITY_PROVIDER_SESSION_STATE_KEY) as
		| AntigravityProviderSessionState
		| undefined;
	if (!existing) {
		existing = {
			close: () => {},
		};
		providerSessionState.set(ANTIGRAVITY_PROVIDER_SESSION_STATE_KEY, existing);
	}
	return existing;
}

interface CloudCodeAssistRequest {
	project: string;
	model: string;
	request: {
		contents: Content[];
		sessionId?: string;
		systemInstruction?: { role?: string; parts: { text: string }[] };
		generationConfig?: {
			maxOutputTokens?: number;
			temperature?: number;
			topP?: number;
			topK?: number;
			presencePenalty?: number;
			thinkingConfig?: ThinkingConfig;
		};
		tools?: { functionDeclarations: Record<string, unknown>[] }[] | undefined;
		toolConfig?: {
			functionCallingConfig: {
				mode: FunctionCallingConfigMode;
				allowedFunctionNames?: string[];
			};
		};
		labels?: Record<string, string>;
		/** Resumes a generation Google split into segments (`followGoogleContinuations`). */
		continuationToken?: string;
	};
	requestType?: string;
	userAgent?: string;
	requestId?: string;
	userPromptId?: string;
	enabledCreditTypes?: string[];
}

interface CloudCodeAssistResponseChunk {
	response?: {
		candidates?: Array<{
			content?: {
				role: string;
				parts?: Array<{
					text?: string;
					thought?: boolean;
					thoughtSignature?: string;
					functionCall?: {
						name: string;
						args: Record<string, unknown>;
						id?: string;
					};
				}>;
			};
			finishReason?: string;
		}>;
		usageMetadata?: {
			promptTokenCount?: number;
			candidatesTokenCount?: number;
			thoughtsTokenCount?: number;
			totalTokenCount?: number;
			cachedContentTokenCount?: number;
		};
		modelVersion?: string;
		responseId?: string;
		promptFeedback?: { blockReason?: string; blockReasonMessage?: string };
	};
	/** In-band stream failure (quota, internal error) delivered as a final JSON event. */
	error?: { code?: number; message?: string; status?: string; details?: unknown[] };
	traceId?: string;
}

export const streamAntigravity = (
	model: Model<Api>,
	context: Context,
	options?: GoogleGeminiCliOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const startTime = performance.now();
		let firstTokenTime: number | undefined;

		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		let rawRequestDump: RawHttpRequestDump | undefined;

		try {
			const apiKeyRaw = options?.apiKey;
			if (!apiKeyRaw) {
				throw new AIError.ConfigurationError(
					"Google Cloud Code Assist requires OAuth authentication. Use /login to authenticate.",
				);
			}

			providerCooldowns.assertReady(PROVIDER_ID);
			const traits = modelTraits(model.id);
			const parsedCredentials = parseAntigravityCredentials(apiKeyRaw);
			const { accessToken } = parsedCredentials;
			// The native client reads `ANTIGRAVITY_PROJECT_ID` at request time, so the
			// override applies per request, not only at login.
			const projectId = process.env.ANTIGRAVITY_PROJECT_ID || parsedCredentials.projectId;
			// The host refreshes credentials before threading them here; a credential
			// that lands expired is refused rather than POSTed stale, and the host's
			// invalidate+retry path brings a fresh one.
			if (parsedCredentials.expiresAt !== undefined && Date.now() >= parsedCredentials.expiresAt) {
				throw new AIError.OAuthError(
					"OAuth token expired before request; please retry, the host refreshes it on the next attempt.",
					{ kind: "token-refresh", provider: model.provider },
				);
			}
			// Every Cloud Code Assist request goes to the daily host, as agy's does;
			// an explicitly configured base URL replaces it. There is no failover host.
			const endpoint = model.baseUrl?.trim().replace(/\/+$/, "") || ANTIGRAVITY_DAILY_ENDPOINT;
			const streamUrl = `${endpoint}/v1internal:streamGenerateContent?alt=sse`;
			const providerState = getAntigravityProviderSessionState(options?.providerSessionState);

			// A host that declares an image contract (Claude behind Antigravity)
			// rejects oversized images, and a rejected image stays in context, so
			// clamp before building; readers without one take images as sent. The
			// cost is one pass over the context, as on `anthropic-messages`: images
			// already within bounds hit the per-image cache and are not decoded.
			const requestContext =
				traits.maxImageDimension !== undefined || traits.maxImagePayloadBytes !== undefined
					? (await prepareAnthropicImageContext(context, withImageContract(model, traits))).context
					: context;
			// Multi-account discovery keys per-account request constants by this
			// credential's identity; see `Model.accountAccess`.
			const accountKey = antigravityAccountKey(parsedCredentials);
			// The backend gates newer models on the client version; a process that
			// skipped discovery (fresh model cache) must still send the current one.
			// Resolved before the body is built: its `userAgent` names the version too.
			await ensureAntigravityVersion(options?.signal);
			let requestBody = buildRequest(
				model,
				requestContext,
				projectId,
				options,
				accountKey,
				parsedCredentials.userTier,
			);
			const replacementPayload = await options?.onPayload?.(requestBody, model);
			if (replacementPayload !== undefined) {
				requestBody = replacementPayload as typeof requestBody;
			}
			// The captured agy 1.5.26 consumer request carries exactly Authorization,
			// Content-Type and the native User-Agent (see `client-identity.ts`), plus
			// the Accept-Encoding: gzip Go adds. The hub subclient adds the correlation headers
			// its 2.34.0 language server names (static analysis): request, prompt
			// and trajectory ids mirroring the envelope, and a fresh trace id.
			// The native client also sends `x-goog-user-project` and
			// `X-Vertex-AI-Labels`, but only on its ADC/quota-project and Vertex
			// auth routes; with the user OAuth token used here they would be wrong.
			// `X-Goog-Ext-525006001-Bin` (a service-tier proto path) is unverified
			// on user-OAuth requests, so it goes out only when
			// PI_AI_ANTIGRAVITY_SERVICE_TIER names the full path. The Claude 4.x
			// thinking beta (not in the Gemini capture) gates Claude 4.x thinking on
			// this route and stays.
			const antigravityTrajectoryId = requestBody.request?.labels?.trajectory_id;
			const antigravityServiceTier = process.env.PI_AI_ANTIGRAVITY_SERVICE_TIER;
			const correlationHeaders: Record<string, string> = sendsCorrelationHeaders()
				? {
						"x-cloudaicompanion-trace-id": newAntigravityTraceId(),
						...(requestBody.requestId ? { "X-Aicode-Request-Id": requestBody.requestId } : {}),
						...(requestBody.userPromptId ? { "X-Aicode-Prompt-Id": requestBody.userPromptId } : {}),
						...(antigravityTrajectoryId ? { "X-Aicode-Trajectory-Id": antigravityTrajectoryId } : {}),
					}
				: {};
			const requestHeaders: Record<string, string> = {
				Authorization: `Bearer ${accessToken}`,
				"Content-Type": "application/json",
				...getAntigravityHeaders(),
				...correlationHeaders,
				...(antigravityServiceTier
					? { "X-Goog-Ext-525006001-Bin": encodeAntigravityServiceTierHeader(antigravityServiceTier) }
					: {}),
				...(traits.claudeThinkingBetaHeader && model.reasoning ? { "anthropic-beta": CLAUDE_THINKING_BETA_HEADER } : {}),
				...options?.headers,
			};
			if (options?.headers) {
				for (const name in options.headers) setHeader(requestHeaders, name, options.headers[name]);
			}
			applyInferenceHeaders(requestHeaders, {
				provider: model.provider,
				protocol: "google",
				sessionId: options?.sessionId,
			});
			const requestBodyJson = JSON.stringify(requestBody);
			rawRequestDump = {
				provider: model.provider,
				api: output.api,
				model: model.id,
				method: "POST",
				body: requestBody,
				headers: requestHeaders,
			};

			const firstEventTimeoutMs =
				options?.streamFirstEventTimeoutMs ??
				getStreamFirstEventTimeoutMs(
					undefined,
					traits.streamFirstEventTimeoutMs ?? DEFAULT_FIRST_EVENT_TIMEOUT_MS,
				);
			const callerSignal = options?.signal;
			const toolNames = new Set(context.tools?.map(t => t.name) ?? []);
			const isFlashLeakModel = traits.flashStreamLeakWorkaround;

			// The stream's `start` event goes out once, before the first content.
			let started = false;
			let sawFinishReason = false;
			let lastResponseId: string | undefined;
			const ensureStarted = () => {
				if (!started) {
					if (!firstTokenTime) firstTokenTime = performance.now();
					stream.push({ type: "start", partial: output });
					started = true;
				}
			};

			const resetOutput = () => {
				output.content = [];
				output.usage = {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				};
				output.stopReason = "stop";
				output.errorMessage = undefined;
				output.timestamp = Date.now();
				sawFinishReason = false;
			};

			const streamResponse = async (
				activeResponse: Response,
				streamUrl: string,
			): Promise<{ meaningful: boolean; strippedPlanningLeak: boolean }> => {
				// Headers already passed the status check. Tell observers before the body
				// is read; the pre-response watchdog was cleared by the caller.
				await notifyProviderResponse(options, activeResponse, model, googleStreamRequestId(activeResponse));
				if (!activeResponse.body) {
					throw new AIError.ProviderResponseError("No response body", {
						provider: model.provider,
						kind: "empty-body",
					});
				}

				// Scoped per attempt so a failed/empty retry cannot leak its
				// response id into the next request's last_execution_id.
				lastResponseId = undefined;

				const textBlocks = new GoogleTextBlocks(output, stream, ensureStarted);
				const blocks = output.content;
				const blockIndex = () => blocks.length - 1;
				const visibleTextHealing = new ThinkingInbandScanner();

				// Reply text passes two holding stages before it reaches `textBlocks`: the
				// planning-leak buffer (flash models) and markup healing. Anything that ends
				// a run of reply text must settle both first, or the next block lands ahead
				// of text that streamed before it.
				let isBuffering = false;
				let textBuffer = "";
				let bufferedTextSignature: string | undefined;
				let strippedPlanningLeak = false;

				const emitHealingEvent = (event: InbandScanEvent, thoughtSignature?: string): void => {
					if (event.type === "text") {
						if (event.text) textBlocks.appendText(event.text, thoughtSignature);
					} else if (event.type === "thinkingDelta") {
						if (event.delta) textBlocks.appendThinking(event.delta);
					}
				};

				const feedVisibleText = (delta: string, thoughtSignature?: string): void => {
					for (const event of visibleTextHealing.feed(delta)) {
						emitHealingEvent(event, thoughtSignature);
					}
				};

				const flushVisibleText = (): void => {
					for (const event of visibleTextHealing.flush()) {
						emitHealingEvent(event);
					}
				};

				// Lands all held reply text; the signature the buffered text carried signs where it landed.
				const settleVisibleText = (): void => {
					const signature = bufferedTextSignature;
					if (isBuffering) {
						const buffered = consumePlanningBuffer(textBuffer, toolNames, true);
						isBuffering = false;
						textBuffer = "";
						bufferedTextSignature = undefined;
						if (buffered.kind === "leak") strippedPlanningLeak = true;
						if (buffered.kind !== "incomplete") feedVisibleText(buffered.visibleText);
					}
					flushVisibleText();
					if (signature) textBlocks.sign(signature, false);
				};

				// An unmarked signature-only part signs the reply text before it, which may still be held.
				const signVisibleText = (thoughtSignature: string): void => {
					if (isBuffering) {
						bufferedTextSignature = retainThoughtSignature(bufferedTextSignature, thoughtSignature);
						return;
					}
					flushVisibleText();
					textBlocks.sign(thoughtSignature, false);
				};

				const responseAbortController = new AbortController();
				const responseSignal = options?.signal
					? AbortSignal.any([options.signal, responseAbortController.signal])
					: responseAbortController.signal;
				const onSseEvent = options?.onSseEvent;
				// Attach the observer only when a diagnostic listener exists: any
				// observer turns on per-line raw capture in `readSseJson`.
				const sseObserver: SseEventObserver | undefined = onSseEvent
					? event => onSseEvent(rawSseEvent(event), model)
					: undefined;
				const resumeSegment = async (continuationToken: string) => {
					// Same transport contract as the initial POST (retry schedule, no absolute
					// fetch timeout that would cut off a segment still decoding), with
					// `CONTINUATION_MAX_ATTEMPTS` and a pre-response watchdog per attempt,
					// cleared once headers arrive.
					let clearWatchdog: (() => void) | undefined;
					let resumed: Response;
					try {
						resumed = await fetchWithRetry(streamUrl, {
							method: "POST",
							headers: requestHeaders,
							body: JSON.stringify({ ...requestBody, request: { ...requestBody.request, continuationToken } }),
							signal: responseSignal,
							prepareInit: () => {
								clearWatchdog?.();
								const watchdog = armPreResponseTimeout(responseSignal, firstEventTimeoutMs);
								clearWatchdog = watchdog.clear;
								return { signal: watchdog.signal };
							},
							maxAttempts: CONTINUATION_MAX_ATTEMPTS,
							defaultDelayMs: attempt => BASE_DELAY_MS * 2 ** attempt,
							maxDelayMs: options?.maxRetryDelayMs ?? RATE_LIMIT_BUDGET_MS,
							fetch: googleFetch,
							shouldRetryResponse: (response, bodyText) =>
								!isUnattributedAntigravity429(
									model.provider,
									response.status,
									response.headers,
									bodyText,
								),
							timeout: false,
						});
						if (!resumed.ok || !resumed.body) {
							const errorText = await resumed.text();
							throw ccaError(resumed.status,
								resumed.headers,
								errorText,
								`Cloud Code Assist API error (${resumed.status}) resuming a long generation: ${errorText}`,
							);
						}
					} finally {
						clearWatchdog?.();
					}
					await notifyProviderResponse(options, resumed, model, googleStreamRequestId(resumed));
					return readSseJson<CloudCodeAssistResponseChunk>(resumed.body, responseSignal, sseObserver);
				};
				const chunks = iterateWithIdleTimeout(
					followGoogleContinuations(
						readSseJson<CloudCodeAssistResponseChunk>(activeResponse.body, responseSignal, sseObserver),
						chunk => chunk.response,
						resumeSegment,
					),
					{
						firstItemTimeoutMs: firstEventTimeoutMs,
						errorMessage: FIRST_EVENT_TIMEOUT_ERROR,
						firstItemErrorMessage: FIRST_EVENT_TIMEOUT_ERROR,
						onFirstItemTimeout: () =>
							responseAbortController.abort(new AIError.StreamTimeoutError(FIRST_EVENT_TIMEOUT_ERROR)),
						abortSignal: options?.signal,
					},
				);
				for await (const chunk of chunks) {
					if (chunk.error) {
						const detail =
							chunk.error.message && chunk.error.status
								? `${chunk.error.message} (${chunk.error.status})`
								: chunk.error.message || chunk.error.status || "unknown error";
						const residue =
							Array.isArray(chunk.error.details) && chunk.error.details.length > 0
								? ` ${JSON.stringify({ error: { status: chunk.error.status, details: chunk.error.details } })}`
								: "";
						const message = `Cloud Code Assist stream error: ${detail}${residue}`;
						throw typeof chunk.error.code === "number" && chunk.error.code >= 400
							? ccaError(chunk.error.code,
									undefined,
									JSON.stringify({ error: chunk.error }),
									message,
								)
							: new AIError.ProviderResponseError(message, { provider: model.provider, kind: "runtime" });
					}
					const responseData = chunk.response;
					if (!responseData) continue;
					if (responseData.responseId) lastResponseId = responseData.responseId;
					if (!responseData.candidates?.length && responseData.promptFeedback?.blockReason) {
						const detail = responseData.promptFeedback.blockReasonMessage;
						throw new AIError.ProviderResponseError(
							`Request blocked by Google (${responseData.promptFeedback.blockReason})${detail ? `: ${detail}` : ""}`,
							{ provider: model.provider, kind: "content-blocked" },
						);
					}

					const candidate = responseData.candidates?.[0];
					if (candidate?.content?.parts) {
						for (const part of candidate.content.parts) {
							const { text, thoughtSignature } = part;
							// A signature-only part carries no text, only a `thoughtSignature`.
							const signatureOnly = text === "" && !part.functionCall ? thoughtSignature : undefined;
							if (isThinkingPart(part)) {
								if (text || signatureOnly) {
									settleVisibleText();
									textBlocks.push(part);
								}
							} else if (text) {
								if (isBuffering) {
									textBuffer += text;
									bufferedTextSignature = retainThoughtSignature(bufferedTextSignature, thoughtSignature);
								} else if (isFlashLeakModel && text.trimStart().startsWith("{")) {
									isBuffering = true;
									textBuffer = text;
									bufferedTextSignature = thoughtSignature;
								} else {
									feedVisibleText(text, thoughtSignature);
								}

								if (isBuffering) {
									const buffered = consumePlanningBuffer(textBuffer, toolNames);
									if (buffered.kind !== "incomplete") {
										if (buffered.kind === "leak") strippedPlanningLeak = true;
										const visibleSignature = bufferedTextSignature;
										isBuffering = false;
										textBuffer = "";
										bufferedTextSignature = undefined;
										feedVisibleText(buffered.visibleText, visibleSignature);
									}
								}
							} else if (signatureOnly) {
								signVisibleText(signatureOnly);
							}

							if (part.functionCall) {
								// Text still buffered here is the planning leak that precedes the call.
								flushVisibleText();
								textBlocks.close();
								isBuffering = false;
								textBuffer = "";
								bufferedTextSignature = undefined;
								const providedId = part.functionCall.id;
								const needsNewId =
									!providedId || output.content.some(b => b.type === "toolCall" && b.id === providedId);
								const toolCallId = needsNewId ? nextToolCallId(part.functionCall.name || "tool") : providedId;

								const toolCall: ToolCall = {
									type: "toolCall",
									id: toolCallId,
									name: part.functionCall.name || "",
									arguments: (part.functionCall.args ?? {}) as Record<string, unknown>,
									...(part.thoughtSignature && { thoughtSignature: part.thoughtSignature }),
								};

								output.content.push(toolCall);
								ensureStarted();
								pushToolCallEvents(toolCall, blockIndex(), output, stream);
							}
						}
					}

					if (candidate?.finishReason) {
						sawFinishReason = true;
						// Gemini finish reasons as omp 19.8.2 mapped them (19.8.4 no longer exports that mapping).
						const reason = candidate.finishReason;
						const mapped =
							reason === "STOP" ? "stop" : reason === "MAX_TOKENS" || reason === "CONTINUATION" ? "length" : "error";
						// Only let a trailing tool call upgrade benign finishes; error finishes
						// (SAFETY, MALFORMED_FUNCTION_CALL, ...) must surface even with tool calls present.
						if ((mapped === "stop" || mapped === "length") && output.content.some(b => b.type === "toolCall")) {
							output.stopReason = "toolUse";
						} else {
							output.stopReason = mapped;
							if (mapped === "error") {
								output.errorMessage = `Generation failed with finish reason: ${candidate.finishReason}`;
							}
						}
					}

					if (responseData.usageMetadata) {
						output.usage = mapGoogleUsage(responseData.usageMetadata);
						calculateCost(model, output.usage, output.timestamp);
					}
				}

				settleVisibleText();
				textBlocks.close();

				return {
					meaningful: hasMeaningfulGoogleContent(output),
					strippedPlanningLeak,
				};
			};

			let receivedContent = false;
			const hasThinkingOutput = () =>
				output.content.some(
					block =>
						block.type === "thinking" && (block.thinking.trim().length > 0 || Boolean(block.thinkingSignature)),
				);

			let pendingErrorBodyGuard: { signal: AbortSignal | undefined; clear: () => void } | undefined;
			try {
				const response = await fetchWithRetry(() => streamUrl, {
					method: "POST",
					headers: requestHeaders,
					body: requestBodyJson,
					signal: callerSignal,
					maxAttempts: MAX_RETRIES + 1,
					defaultDelayMs: attempt => BASE_DELAY_MS * 2 ** attempt,
					maxDelayMs: options?.maxRetryDelayMs ?? RATE_LIMIT_BUDGET_MS,
					fetch: async (input, init) => {
						// Each transport attempt gets its own guard. Error bodies keep it
						// after headers; successful SSE uses the iterator's idle watchdog.
						const watchdog = armPreResponseTimeout(init?.signal ?? undefined, firstEventTimeoutMs);
						try {
							const response = await googleFetch(input, { ...init, signal: watchdog.signal });
							if (response.ok) watchdog.clear();
							else pendingErrorBodyGuard = watchdog;
							return response;
						} catch (error) {
							watchdog.clear();
							if (watchdog.signal?.aborted && !callerSignal?.aborted) throw watchdog.signal.reason;
							throw error;
						}
					},
					shouldRetryResponse: (response, bodyText) => {
						// The cloned error body is complete; don't time out retry backoff.
						pendingErrorBodyGuard?.clear();
						pendingErrorBodyGuard = undefined;
						// A 429 without quota attribution is a refusal of this request,
						// not a quota window: replaying it only repeats the refusal.
						return !isUnattributedAntigravity429(
							model.provider,
							response.status,
							response.headers,
							bodyText,
						);
					},
					timeout: false,
				});

				if (!response.ok) {
					const errorText = await response.text();
					const validationUrl = extractGoogleValidationUrl(errorText);
					const errorMessage = validationUrl
						? formatGoogleValidationRequiredMessage(
								validationUrl,
								"retry your request",
								parsedCredentials.email,
							)
						: errorText;
					throw ccaError(response.status,
						response.headers,
						errorText,
						`Cloud Code Assist API error (${response.status}): ${errorMessage}`,
					);
				}

				const requestUrl = response.url;
				let currentResponse = response;

				for (let emptyAttempt = 0; emptyAttempt <= MAX_EMPTY_STREAM_RETRIES; emptyAttempt++) {
					if (options?.signal?.aborted) {
						throw new AIError.AbortError("Request was aborted");
					}

					if (emptyAttempt > 0) {
						const backoffMs = EMPTY_STREAM_BASE_DELAY_MS * 2 ** (emptyAttempt - 1);
						try {
							await scheduler.wait(backoffMs, { signal: options?.signal });
						} catch {
							throw new AIError.AbortError("Request was aborted");
						}

						if (!requestUrl) {
							throw new AIError.ConfigurationError("Missing request URL");
						}

						currentResponse = await googleFetch(requestUrl, {
							method: "POST",
							headers: requestHeaders,
							body: requestBodyJson,
							signal: options?.signal,
						});

						if (!currentResponse.ok) {
							const retryErrorText = await currentResponse.text();
							throw ccaError(currentResponse.status,
								currentResponse.headers,
								retryErrorText,
								`Cloud Code Assist API error (${currentResponse.status}): ${retryErrorText}`,
							);
						}
					}

					const streamed = await streamResponse(currentResponse, streamUrl);
					// Advisor mode may accept eventless silence; normal sessions
					// surface it to final-output recovery.
					const thoughtOnly = hasThinkingOutput();
					const acceptedSilence = options?.acceptEmptyResponse === true && !streamed.strippedPlanningLeak;
					if (output.stopReason !== "stop" || streamed.meaningful || acceptedSilence) {
						receivedContent = streamed.meaningful || acceptedSilence;
						break;
					}

					// A thought-only STOP is a complete provider response, not a
					// transiently empty transport. Replaying the identical request
					// burns another full reasoning pass; let session recovery add
					// an explicit final-output reminder instead.
					if (thoughtOnly) break;

					if (emptyAttempt < MAX_EMPTY_STREAM_RETRIES) {
						resetOutput();
					}
				}

				if (output.stopReason === "aborted" || output.stopReason === "error") {
					throw new AIError.ProviderResponseError(output.errorMessage ?? "An unknown error occurred", {
						provider: model.provider,
						kind: "output",
					});
				}

				if (!receivedContent) {
					const thoughtOnly = hasThinkingOutput();
					throw new AIError.ProviderResponseError(
						thoughtOnly
							? "Cloud Code Assist API returned a thought-only response without final output"
							: "Cloud Code Assist API returned an empty response",
						{
							provider: model.provider,
							kind: thoughtOnly ? "empty-output" : "empty-body",
						},
					);
				}

				if (options?.signal?.aborted) {
					throw new AIError.AbortError("Request was aborted");
				}

				if (!sawFinishReason) {
					throw new AIError.ProviderResponseError(
						"Cloud Code Assist stream ended without a finish reason (connection dropped or response truncated)",
						{ provider: model.provider, kind: "incomplete-stream" },
					);
				}

				// Commit after a fully successful attempt (content + finish reason);
				// used as the next request's last_execution_id by the identity that
				// sent this one. Overwrite even when undefined so a response without
				// an id can't leave a stale value.
				const envelopeIdentity = getAntigravityEnvelopeIdentity(providerState, accountKey);
				if (envelopeIdentity) {
					envelopeIdentity.lastExecutionId = lastResponseId;
				}
			} catch (caughtError) {
				if (callerSignal?.aborted) throw new AIError.AbortError("Request was aborted");
				// A watchdog that fired while an error body was read reports its own reason.
				throw caughtError instanceof Error &&
					caughtError.name === "AbortError" &&
					pendingErrorBodyGuard?.signal?.aborted
					? pendingErrorBodyGuard.signal.reason
					: caughtError;
			} finally {
				pendingErrorBodyGuard?.clear();
				pendingErrorBodyGuard = undefined;
			}

			output.duration = performance.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			const result = await AIError.finalize(error, { api: model.api, signal: options?.signal, rawRequestDump });
			output.stopReason = result.stopReason;
			output.errorStatus = result.status;
			output.errorId = result.id;
			output.errorMessage = result.message;
			// A real quota limit blocks only this model on the account (see `cloudCodeAssistError`).
			if (result.modelScoped) output.errorModelScoped = true;
			output.duration = performance.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
};

const INT63_MASK = (1n << 63n) - 1n;
const ANTIGRAVITY_RANDOM_BOUND = 9_000_000_000_000_000_000n;

function formatSignedDecimalSessionId(value: bigint): string {
	return `-${value.toString()}`;
}

function deriveSignedDecimalFromHash(text: string): string {
	const digest = Bun.SHA256.hash(text);
	let value = 0n;
	for (let index = 0; index < 8; index += 1) {
		value = (value << 8n) | BigInt(digest[index] ?? 0);
	}
	return formatSignedDecimalSessionId(value & INT63_MASK);
}

function randomBoundedInt63(maxExclusive: bigint): bigint {
	while (true) {
		const bytes = randomBytes(8);
		let value = 0n;
		for (const byte of bytes) {
			value = (value << 8n) | BigInt(byte);
		}
		value &= INT63_MASK;
		if (value < maxExclusive) {
			return value;
		}
	}
}

function randomSignedDecimalSessionId(): string {
	return formatSignedDecimalSessionId(randomBoundedInt63(ANTIGRAVITY_RANDOM_BOUND));
}

function getFirstUserTextForAntigravitySession(context: Context): string | undefined {
	for (const message of context.messages) {
		if (message.role !== "user") {
			continue;
		}

		if (typeof message.content === "string") {
			return message.content;
		}

		if (Array.isArray(message.content)) {
			const firstTextPart = message.content.find((item): item is TextContent => item.type === "text");
			return firstTextPart?.text;
		}

		return undefined;
	}

	return undefined;
}

function deriveAntigravitySessionId(context: Context): string {
	const text = getFirstUserTextForAntigravitySession(context);
	if (text && text.trim().length > 0) {
		return deriveSignedDecimalFromHash(text);
	}

	return randomSignedDecimalSessionId();
}

function normalizeAntigravityTools(
	tools: CloudCodeAssistRequest["request"]["tools"],
): CloudCodeAssistRequest["request"]["tools"] {
	return tools?.map(tool => ({
		...tool,
		functionDeclarations: tool.functionDeclarations.map(declaration => {
			if ("parameters" in declaration) {
				return declaration;
			}

			const { parametersJsonSchema, ...rest } = declaration;
			return {
				...rest,
				parameters: normalizeSchemaForCCA(parametersJsonSchema),
			};
		}),
	}));
}

interface AntigravityRequestEnvelope {
	sessionId: string;
	requestId: string;
	labels: Record<string, string>;
	/** Top-level `userPromptId`; see {@link buildAntigravityRequestEnvelope}. */
	userPromptId: string;
}

/**
 * Build the Antigravity request envelope (sessionId, structured requestId,
 * labels) advancing the per-conversation session state. Mirrors the real
 * `antigravity/hub` client: `requestId` is `agent/<agentId>/<ts>/<trajectoryId>/<step>`
 * where `<step>` counts the trajectory's steps so far (each user turn, model
 * turn and tool result is one step: 1 on the first request, 3 after one tool
 * round trip), `labels.last_step_index` trails it by one, `labels.cascade_id`
 * and `labels.root_cascade_id` repeat the agentId, and `labels.request_id` is
 * `<trajectoryId>-<n>` for the n-th (0-based) request of the trajectory. Labels
 * are inserted in alphabetical key order like the real client. The step never
 * moves backwards, so a compacted or resent context still advances it. The
 * identity is the serving account's (see
 * {@link AntigravityProviderSessionState.identities}), so a credential rotation
 * never carries one cascade across accounts; without an account key it is the
 * flat session state, and without session state (direct callers/tests) it
 * falls back to ephemeral ids.
 *
 * `userPromptId` is the top-level `user_prompt_id` the 2.34.0 envelope proto
 * gained. It takes the `labels.request_id` value (`<trajectoryId>-<n>`), which
 * matches the field name and is per request like the native id; the exact
 * value the native client sends is unverified.
 */
function buildAntigravityRequestEnvelope(
	model: Model<Api>,
	context: Context,
	profile: AntigravityModelWireProfile | undefined,
	sessionState: AntigravityProviderSessionState | undefined,
	accountKey: string | undefined,
): AntigravityRequestEnvelope {
	const state = getAntigravityEnvelopeIdentity(sessionState, accountKey);
	const contextSteps = Math.max(1, context.messages.length);
	let requestIndex = 0;
	if (state) {
		state.agentId ??= randomUUID();
		state.trajectoryId ??= newAntigravityTrajectoryId();
		state.sessionId ??= randomSignedDecimalSessionId();
		state.stepIndex = Math.max(contextSteps, (state.stepIndex ?? 0) + 1);
		requestIndex = state.requestCount ?? 0;
		state.requestCount = requestIndex + 1;
	}
	const agentId = state?.agentId ?? randomUUID();
	const trajectoryId = state?.trajectoryId ?? newAntigravityTrajectoryId();
	const sessionId = state?.sessionId ?? deriveAntigravitySessionId(context);
	const step = state?.stepIndex ?? contextSteps;
	const requestId = `agent/${agentId}/${Date.now()}/${trajectoryId}/${step}`;
	// agy labels what the cascade has used so far, not just the serving model:
	// every assistant turn in the conversation counts, plus the serving model.
	// Assumption: `used_claude_conservative` carries the same value as
	// `used_claude` (they are equal in every observed request).
	const usedClasses = new Set([
		modelTraits(model.id).class,
		...context.messages.filter(message => message.role === "assistant").map(message => modelTraits(message.model).class),
	]);
	const usedClaude = String(usedClasses.has("anthropic"));
	const labels: Record<string, string> = {};
	labels.cascade_id = agentId;
	if (state?.lastExecutionId) labels.last_execution_id = state.lastExecutionId;
	labels.last_step_index = String(step - 1);
	if (profile?.modelEnum !== undefined) labels.model_enum = profile.modelEnum;
	labels.request_id = `${trajectoryId}-${requestIndex}`;
	labels.root_cascade_id = agentId;
	labels.trajectory_id = trajectoryId;
	const trajectorySource = getAntigravityTrajectorySource();
	if (trajectorySource) labels.trajectory_source = trajectorySource;
	labels.used_claude = usedClaude;
	labels.used_claude_conservative = usedClaude;
	labels.used_non_gemini_model = String([...usedClasses].some(modelClass => modelClass !== "gemini"));
	return { sessionId, requestId, labels, userPromptId: labels.request_id };
}

/** Free tier id `loadCodeAssist` reports (`currentTier.id`). */
const ANTIGRAVITY_FREE_TIER_ID = "free-tier";

/**
 * Top-level `enabledCreditTypes` for an Antigravity envelope. The 2.34.0
 * envelope proto gained the repeated enum `enabled_credit_types`, whose only
 * value is `GOOGLE_ONE_AI`; when the native client sets it, and which tiers
 * it applies to, is unverified. omp sends it only for an account whose
 * reported tier is known and not `free-tier` (a Google One AI plan is a paid
 * tier), or exactly the values PI_AI_ANTIGRAVITY_CREDIT_TYPES lists
 * (comma-separated); a free or unknown tier sends nothing.
 */
function getAntigravityEnabledCreditTypes(userTier: string | undefined): string[] | undefined {
	const override = process.env.PI_AI_ANTIGRAVITY_CREDIT_TYPES?.split(",")
		.map(value => value.trim())
		.filter(value => value.length > 0);
	if (override && override.length > 0) return override;
	return userTier && userTier !== ANTIGRAVITY_FREE_TIER_ID ? ["GOOGLE_ONE_AI"] : undefined;
}

export function buildRequest(
	model: Model<Api>,
	context: Context,
	projectId: string,
	options: GoogleGeminiCliOptions = {},
	/** Serving credential's account key; selects its discovered Antigravity request constants. */
	accountKey?: string,
	/** Serving credential's reported tier id; gates Antigravity `enabledCreditTypes`. */
	userTier?: string,
): CloudCodeAssistRequest {
	const traits = modelTraits(model.id);
	// Prompt hygiene: neither the fingerprinted requirement-keyword citation nor
	// omp's identity sentence leaves the machine.
	let systemPrompts = normalizeSystemPrompts(context.systemPrompt)
		.map(scrubSystemBlock)
		.filter(prompt => prompt.trim().length > 0);
	let contents = convertMessages(
		googleWireModel(model, traits),
		withScrubbedHistory(withoutUnsignedThinking(context, model, traits)),
	);
	// Cloud Code Assist matches its refusal fingerprints against the
	// systemInstruction field alone: the prompt it refuses there passes
	// unchanged as first-turn user content. The whole system prompt goes to
	// the start of the first user turn instead, and no systemInstruction is
	// sent; without a user turn it stays the system instruction.
	let contextMoveSize = 0;
	const contextMove = moveSystemContext(systemPrompts, contents);
	if (contextMove) {
		contextMoveSize = systemPrompts.reduce((sum, block) => sum + block.length, 0);
		systemPrompts = [];
		contents = contextMove;
	}
	const generationConfig: CloudCodeAssistRequest["request"]["generationConfig"] = {};
	if (options.temperature !== undefined) {
		generationConfig.temperature = options.temperature;
	}
	if (options.maxTokens !== undefined) {
		generationConfig.maxOutputTokens = options.maxTokens;
	}
	if (options.topP !== undefined) {
		generationConfig.topP = options.topP;
	}
	if (options.topK !== undefined) {
		generationConfig.topK = options.topK;
	}
	if (options.presencePenalty !== undefined) {
		generationConfig.presencePenalty = options.presencePenalty;
	}

	// Thinking config
	if (options.thinking?.enabled && model.reasoning) {
		generationConfig.thinkingConfig = {
			includeThoughts: !options.hideThinkingSummary,
		};
		// Gemini 3 models use thinkingLevel, older models use thinkingBudget
		if (options.thinking.level !== undefined) {
			// Cast to any since our GoogleThinkingLevel mirrors Google's ThinkingLevel enum values
			generationConfig.thinkingConfig.thinkingLevel = options.thinking.level as any;
		} else if (options.thinking.budgetTokens !== undefined) {
			generationConfig.thinkingConfig.thinkingBudget = options.thinking.budgetTokens;
		}
	} else if (options.thinking?.suppress && model.reasoning) {
		// Explicit off: omitting thinkingConfig re-applies the per-id baked
		// server default (the model silently thinks and bills the tokens).
		const suppress = options.thinking.suppress;
		generationConfig.thinkingConfig = { includeThoughts: false };
		if ("level" in suppress) {
			// Cast to any since our GoogleThinkingLevel mirrors Google's ThinkingLevel enum values
			generationConfig.thinkingConfig.thinkingLevel = suppress.level as any;
		} else {
			generationConfig.thinkingConfig.thinkingBudget = suppress.budget;
		}
	}

	const request: CloudCodeAssistRequest["request"] = {
		contents,
	};

	// System instruction is an object with parts, not a plain string. Antigravity
	// tags it with role "user" to mirror the real client.
	if (systemPrompts.length > 0) {
		request.systemInstruction = {
			role: "user",
			parts: systemPrompts.map(text => ({ text })),
		};
	}

	if (context.tools && context.tools.length > 0) {
		request.tools = scrubDescriptions(normalizeAntigravityTools(convertTools(context.tools, traits)));
		if (options.toolChoice) {
			const choice = options.toolChoice;
			if (typeof choice === "string") {
				const mode = mapToolChoice(choice);
				if (mode !== "AUTO") {
					request.toolConfig = {
						functionCallingConfig: { mode },
					};
				}
			} else {
				request.toolConfig = {
					functionCallingConfig: {
						mode: "ANY",
						allowedFunctionNames: [...choice.allowedFunctionNames],
					},
				};
			}
			// Cloud Code Assist drops `toolConfig` on Antigravity's Gemini routes:
			// the backend answers in text under `mode: "ANY"` and still emits calls
			// under `"NONE"`. Claude routes implement it, so only Gemini needs the
			// forced choice restated in the transcript.
			if (
				traits.class !== "anthropic" &&
				request.toolConfig?.functionCallingConfig.mode === "ANY"
			) {
				contents.push({ role: "user", parts: [{ text: forcedToolDirective }] });
			}
		}
		// Antigravity's default tool mode is VALIDATED (verified for Gemini and
		// Claude); an explicit non-auto tool choice above wins.
		if (!request.toolConfig) {
			request.toolConfig = {
				functionCallingConfig: { mode: "VALIDATED" as FunctionCallingConfigMode },
			};
		}
	}

	// Claude on Antigravity always forces VALIDATED, even with no tools declared.
	if (traits.claudeToolMode) {
		request.toolConfig = {
			functionCallingConfig: {
				mode: "VALIDATED" as FunctionCallingConfigMode,
			},
		};
	}

	const wireModelId = options.requestModelId ?? routingFor(model.id)?.requestModelId ?? model.id;

	// The native client sends each SKU's own constants from the account's
	// roster: a fixed output cap independent of the thinking budget
	// (reassigned so it keeps its slot ahead of thinkingConfig) and the
	// `model_enum` label.
	const profile = getAntigravityModelWireProfile(
		wireModelId,
		accountProfiles(accountKey),
		sharedProfiles(),
	);
	if (profile?.maxOutputTokens !== undefined) {
		generationConfig.maxOutputTokens = profile.maxOutputTokens;
	}
	const thinkingConfig = generationConfig.thinkingConfig;
	if (
		profile &&
		thinkingConfig &&
		options.thinking?.enabled &&
		isTierVariantWireId(wireModelId)
	) {
		// A tier SKU fixes its own thinking strength; the effort only chose
		// the SKU. Send it the way the SKU advertises: a level when it has
		// one, else its budget (`-1` is dynamic).
		if (profile.thinkingLevel !== undefined) {
			generationConfig.thinkingConfig = {
				includeThoughts: thinkingConfig.includeThoughts,
				thinkingLevel: profile.thinkingLevel,
			};
		} else if (profile.thinkingBudget !== undefined) {
			generationConfig.thinkingConfig = {
				includeThoughts: thinkingConfig.includeThoughts,
				thinkingBudget: profile.thinkingBudget,
			};
		}
	}
	const state = getAntigravityProviderSessionState(options.providerSessionState);
	const envelope = buildAntigravityRequestEnvelope(model, context, profile, state, accountKey);
	request.labels = envelope.labels;
	if (Object.keys(generationConfig).length > 0) {
		request.generationConfig = generationConfig;
	}
	request.sessionId = envelope.sessionId;
	if (contextMove) reportSystemContextMove(options.sessionId ?? envelope.sessionId, contextMoveSize);
	const enabledCreditTypes = getAntigravityEnabledCreditTypes(userTier);
	// Field by field against the captured agy 1.5.26 envelope: `project`,
	// `requestId`, `request` (labels incl. `trajectory_source`, sessionId,
	// generationConfig), `model` and `userAgent: "antigravity"` match. Kept
	// divergences: the capture also sends top-level `requestType: "agent"`,
	// which is omitted: sending it drew false 429s; `userPromptId` (2.34.0
	// envelope proto) goes out only for the hub; `enabledCreditTypes` stays
	// tier-gated (the capture's account reported no paid tier).
	return {
		project: projectId,
		requestId: envelope.requestId,
		request,
		model: wireModelId,
		userAgent: getAntigravityEnvelopeUserAgent(),
		...(sendsCorrelationHeaders() ? { userPromptId: envelope.userPromptId } : {}),
		...(enabledCreditTypes ? { enabledCreditTypes } : {}),
	};
}
