/**
 * Account roster discovery: `fetchAvailableModels` on the
 * daily Cloud Code Assist host; each row's request constants (model enum,
 * fixed output cap, SKU thinking) are kept per account; effort-tier SKUs
 * collapse to logical ids through the reviewed table; a missing capability
 * flag reads as unknown and takes the bundled row's value.
 */
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import type { Api, ModelSpec, ThinkingConfig } from "@oh-my-pi/pi-ai/types";
import { collapseVariants } from "@oh-my-pi/pi-catalog/compat/collapse";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type } from "@oh-my-pi/omptype";
import { type AntigravityModelWireProfile, ensureAntigravityVersion, getAntigravityHeaders } from "../client-identity";
import { ANTIGRAVITY_DAILY_ENDPOINT, PROVIDER_API, PROVIDER_ID } from "../constants";
import { providerCooldowns } from "../cooldown";
import { googleFetch } from "../google-http";
import { antigravityAccountKey, type ParsedCredentials, parseAntigravityCredentials } from "../credentials";
import {
	type AntigravityModelConfig,
	COLLAPSE_TABLE,
	EXCLUDED_MODEL_IDS,
	fallbackThinking,
	familyForWireId,
	IMAGE_MODEL_IDS,
	STATIC_ROWS,
	type StaticModelRow,
	toModelConfig,
} from "./catalog";
import { type ModelRouting, recordDiscovery } from "./wire-state";

const FETCH_AVAILABLE_MODELS_PATH = "/v1internal:fetchAvailableModels";
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 64_000;
// Listed but not models to pick (the "sonar" slot is the native client's tool-call monitor).
const DISCOVERY_DENYLIST: Readonly<Record<string, true>> = {
	chat_20706: true,
	chat_23310: true,
	"gemini-2.5-pro": true,
	"gemini-4-hydrogen-sonar": true,
};
/** `fetchAvailableModels` `thinkingLevel` → wire `thinkingConfig.thinkingLevel`. */
const THINKING_LEVELS: Readonly<Record<number, AntigravityModelWireProfile["thinkingLevel"]>> = {
	1: "LOW",
	2: "MEDIUM",
	3: "HIGH",
	100: "xhigh",
};
/** Pinned prices where the roster reports $0 and no first-party peer row exists. */
const COST_PATCHES: Readonly<Record<string, StaticModelRow["cost"]>> = {
	"gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
	"gemini-4-neon": { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
};
/** First-party ids that price google-antigravity ids, looked up in google / google-vertex / anthropic. */
const PRICING_PEER_IDS: Readonly<Record<string, string>> = {
	"gemini-3-pro": "gemini-3-pro-preview",
	"gemini-3.1-pro": "gemini-3.1-pro-preview",
	"claude-opus-4-5": "claude-opus-4-5@20251101",
	"claude-opus-4-6": "claude-opus-4-6@default",
	"claude-sonnet-4-5": "claude-sonnet-4-5@20250929",
	"claude-sonnet-4-6": "claude-sonnet-4-6@default",
	"claude-opus-5-5": "claude-opus-5-5@default",
	"claude-sonnet-5-5": "claude-sonnet-5-5@default",
};

const optional = <T>(guard: (value: unknown) => value is T) => type("unknown").pipe(value => (guard(value) ? value : undefined));
const isString = (value: unknown): value is string => typeof value === "string";
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

const apiModelSchema = type({
	"displayName?": optional(isString),
	"supportsImages?": optional(isBoolean),
	"supportsThinking?": optional(isBoolean),
	"thinkingBudget?": optional(isNumber),
	"thinkingLevel?": optional(isNumber),
	"maxTokens?": optional(isNumber),
	"maxOutputTokens?": optional(isNumber),
	"model?": optional(isString),
	"isInternal?": optional(isBoolean),
	"disabled?": optional(isBoolean),
});
export type AntigravityDiscoveryApiModel = typeof apiModelSchema.infer;

export interface AntigravityDiscoveryApiResponse {
	models?: Record<string, AntigravityDiscoveryApiModel>;
	imageGenerationModelIds?: string[];
}

export function parseAntigravityDiscoveryResponse(value: unknown): AntigravityDiscoveryApiResponse | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const out: AntigravityDiscoveryApiResponse = {};
	if ("models" in value && value.models && typeof value.models === "object") {
		out.models = {};
		for (const [modelId, modelValue] of Object.entries(value.models)) {
			if (!modelValue || typeof modelValue !== "object") continue;
			const parsed = apiModelSchema(modelValue);
			if (!(parsed instanceof type.errors)) out.models[modelId] = parsed;
		}
	}
	if ("imageGenerationModelIds" in value && Array.isArray(value.imageGenerationModelIds)) {
		out.imageGenerationModelIds = value.imageGenerationModelIds.filter(isString);
	}
	return out;
}

/**
 * `fetchAvailableModels` body (2.34.0 `FetchAvailableModelsRequest`): `project`
 * (ANTIGRAVITY_PROJECT_ID wins), a native-shaped `requestId`, `entitlement` only
 * when a tier is known, `location` only when set. Nothing is guessed.
 */
export function buildAntigravityFetchModelsBody(options: {
	projectId?: string;
	userTier?: string;
	location?: string;
	requestId?: string;
}): Record<string, unknown> {
	const project = process.env.ANTIGRAVITY_PROJECT_ID || options.projectId;
	const userTier = options.userTier || process.env.PI_AI_ANTIGRAVITY_USER_TIER || process.env.AICODE_USER_TIER;
	const location = options.location || process.env.PI_AI_ANTIGRAVITY_LOCATION;
	return {
		...(project ? { project } : {}),
		requestId: options.requestId ?? `agent/${crypto.randomUUID()}/${Date.now()}/${crypto.randomUUID()}/1`,
		...(userTier ? { entitlement: { userTier } } : {}),
		...(location ? { location } : {}),
	};
}

export type DiscoveryResponse =
	| { payload: AntigravityDiscoveryApiResponse; endpoint: string }
	| { rejectedStatus: 401 | 403 };

/** One roster fetch across the endpoints; `null` is a transient or malformed failure. */
export async function fetchAntigravityDiscoveryResponse(options: {
	token: string;
	projectId?: string;
	userTier?: string;
	endpoint?: string;
	signal?: AbortSignal;
}): Promise<DiscoveryResponse | null> {
	await ensureAntigravityVersion(options.signal);
	// The daily host, as agy uses; AICODE_ENDPOINT_URL (the native override) or an explicit endpoint replaces it.
	const endpoint = (options.endpoint || process.env.AICODE_ENDPOINT_URL || ANTIGRAVITY_DAILY_ENDPOINT).replace(/\/+$/, "");
	let response: Response;
	try {
		response = await googleFetch(`${endpoint}${FETCH_AVAILABLE_MODELS_PATH}`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${options.token}`,
				"Content-Type": "application/json",
				...getAntigravityHeaders(),
			},
			body: JSON.stringify(buildAntigravityFetchModelsBody(options)),
			signal: options.signal,
		});
	} catch {
		return null;
	}
	if (!response.ok) return response.status === 401 || response.status === 403 ? { rejectedStatus: response.status } : null;
	try {
		const payload = parseAntigravityDiscoveryResponse(await response.json());
		return payload ? { payload, endpoint } : null;
	} catch {
		return null;
	}
}

/** Request constants the native client derives from one roster row. */
export function antigravityWireProfileOf(model: AntigravityDiscoveryApiModel): AntigravityModelWireProfile | undefined {
	const profile: AntigravityModelWireProfile = {};
	if (model.model) profile.modelEnum = model.model;
	if (model.maxOutputTokens !== undefined && model.maxOutputTokens > 0) profile.maxOutputTokens = model.maxOutputTokens;
	const level = model.thinkingLevel === undefined ? undefined : THINKING_LEVELS[model.thinkingLevel];
	if (level !== undefined) profile.thinkingLevel = level;
	if (model.thinkingBudget !== undefined) profile.thinkingBudget = model.thinkingBudget;
	return Object.keys(profile).length > 0 ? profile : undefined;
}

const STATIC_BY_ID = new Map(STATIC_ROWS.map(row => [row.id, row]));

function peerCost(modelId: string): StaticModelRow["cost"] | undefined {
	const peerId = PRICING_PEER_IDS[modelId];
	for (const candidate of peerId && peerId !== modelId ? [peerId, modelId] : [modelId]) {
		for (const provider of ["google", "google-vertex", "anthropic"]) {
			const cost = getBundledModel(provider as never, candidate as never)?.cost;
			if (cost && (cost.input !== 0 || cost.output !== 0 || cost.cacheRead !== 0 || cost.cacheWrite !== 0)) {
				return { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite };
			}
		}
	}
	return undefined;
}

export interface DiscoveredRoster {
	models: AntigravityModelConfig[];
	routing: Record<string, ModelRouting>;
	profiles: Record<string, AntigravityModelWireProfile>;
}

/** Roster payload → registered rows, routing, and per-SKU wire profiles. */
export function buildDiscoveredRoster(payload: AntigravityDiscoveryApiResponse, endpoint: string): DiscoveredRoster {
	const profiles: Record<string, AntigravityModelWireProfile> = {};
	const specs: ModelSpec<Api>[] = [];
	for (const [modelId, model] of Object.entries(payload.models ?? {})) {
		if (Object.hasOwn(DISCOVERY_DENYLIST, modelId) || Object.hasOwn(EXCLUDED_MODEL_IDS, modelId)) continue;
		// Internal rows and rows the backend marks unavailable 404 on inference.
		if (model.isInternal === true || model.disabled === true) continue;
		const familyId = familyForWireId(modelId)?.id ?? modelId;
		const reference = STATIC_BY_ID.get(familyId);
		const supportsImages = model.supportsImages ?? reference?.input.includes("image") ?? false;
		const profile = antigravityWireProfileOf(model);
		if (profile) profiles[modelId] = profile;
		specs.push({
			id: modelId,
			name: model.displayName || modelId,
			api: PROVIDER_API as Api,
			provider: PROVIDER_ID,
			baseUrl: endpoint,
			reasoning: model.supportsThinking ?? reference?.reasoning ?? false,
			input: supportsImages ? ["text", "image"] : ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: model.maxTokens && model.maxTokens > 0 ? model.maxTokens : DEFAULT_CONTEXT_WINDOW,
			maxTokens: model.maxOutputTokens && model.maxOutputTokens > 0 ? model.maxOutputTokens : DEFAULT_MAX_TOKENS,
		} as ModelSpec<Api>);
	}
	// The reviewed table first, then the host's automatic `X`/`X-thinking` pairing.
	const collapsed = collapseVariants(collapseVariants(specs, { table: COLLAPSE_TABLE }));
	const imageIds = new Set(payload.imageGenerationModelIds ?? []);
	const routing: Record<string, ModelRouting> = {};
	const models: AntigravityModelConfig[] = [];
	for (const spec of collapsed) {
		const reference = STATIC_BY_ID.get(spec.id);
		const image = Object.hasOwn(IMAGE_MODEL_IDS, spec.id) || imageIds.has(spec.id);
		const thinking: ThinkingConfig | undefined = spec.reasoning
			? (spec.thinking ?? reference?.thinking ?? fallbackThinking(spec.id))
			: undefined;
		routing[spec.id] = {
			...(spec.requestModelId ? { requestModelId: spec.requestModelId } : {}),
			...(thinking?.effortRouting ? { effortRouting: { ...thinking.effortRouting } } : {}),
		};
		const cost = reference?.cost ?? COST_PATCHES[spec.id] ?? peerCost(spec.id) ?? spec.cost;
		models.push(
			toModelConfig({
				id: spec.id,
				name: spec.name,
				...(image ? { kind: "image" } : {}),
				reasoning: image ? false : (spec.reasoning ?? false),
				...(thinking && !image ? { thinking } : {}),
				input: spec.input,
				cost: { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite },
				contextWindow: spec.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
				maxTokens: spec.maxTokens ?? DEFAULT_MAX_TOKENS,
				...(reference?.promptCache ? { promptCache: reference.promptCache } : {}),
				...(image ? { supportsTools: false } : {}),
			}),
		);
	}
	models.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
	return { models, routing, profiles };
}

/** `OMP_ANTIGRAVITY_DISCOVERY_REFRESH` set to `1` or `true` turns on discovery from the stored login. */
function discoveryRefreshEnabled(): boolean {
	const value = process.env.OMP_ANTIGRAVITY_DISCOVERY_REFRESH?.trim().toLowerCase();
	return value === "1" || value === "true";
}

/**
 * The structured key of the stored login behind `apiKey`: the access token the
 * host peeked (bare or structured), or with none (the stored one expired) the
 * account the host's peek picks among expired ones. The host's own on-use path
 * resolves the row, so a token that is expired or due within its refresh
 * window is refreshed there and the host stores the new one.
 */
async function storedLoginKey(apiKey: string | undefined, hostAuth: AuthStorage, signal?: AbortSignal): Promise<string> {
	const access =
		apiKey === undefined
			? await hostAuth.keys.peek(PROVIDER_ID, { includeExpired: true })
			: apiKey.trimStart().startsWith("{")
				? parseAntigravityCredentials(apiKey).accessToken
				: apiKey;
	if (!access) throw new Error("google-antigravity discovery skipped: no login");
	const row = hostAuth.credentials
		.list(PROVIDER_ID)
		.find(entry => entry.credential.type === "oauth" && entry.credential.access === access);
	if (!row) throw new Error("google-antigravity discovery skipped: no stored login holds the key omp passed");
	const resolved = await hostAuth.oauth.accessById(PROVIDER_ID, row.id, { signal });
	if (!resolved?.ok) throw new Error(`google-antigravity discovery skipped: ${resolved?.error ?? "the stored login was removed"}`);
	return resolved.apiKey;
}

/**
 * `fetchDynamicModels` for the provider. omp 19.4.9 peeks the key without the
 * provider's `getApiKey`, so discovery gets the bare stored access token, which
 * names no project, or nothing once that token expired.
 *
 * By default discovery refreshes nothing: given a bare token it sends nothing
 * and returns the bundled roster. With {@link discoveryRefreshEnabled}, the
 * project and tier come from the stored login in `hostAuth` (the host's
 * credential store, taken from the session context), whose token the host
 * refreshes first when due. Either way a missing token, a cooling provider
 * (checked before any request, a refresh included), a 401/403, or a transient
 * failure throws, which leaves the host's cached roster in place and retries
 * later.
 */
export async function fetchAntigravityModels(
	apiKey: string | undefined,
	options: { signal?: AbortSignal; hostAuth?: AuthStorage } = {},
): Promise<AntigravityModelConfig[]> {
	if (discoveryRefreshEnabled()) {
		providerCooldowns.assertReady(PROVIDER_ID);
		if (!options.hostAuth) throw new Error("google-antigravity discovery skipped: the stored login is read in an omp session, and none has started yet");
		const key = await storedLoginKey(apiKey, options.hostAuth, options.signal);
		return discoverRoster(parseAntigravityCredentials(key), options.signal);
	}
	if (!apiKey) throw new Error("google-antigravity discovery skipped: no login");
	if (!apiKey.trimStart().startsWith("{")) return STATIC_ROWS.map(toModelConfig);
	const credentials = parseAntigravityCredentials(apiKey);
	providerCooldowns.assertReady(PROVIDER_ID);
	if (credentials.expiresAt !== undefined && credentials.expiresAt <= Date.now()) {
		throw new Error("google-antigravity discovery skipped: access token expired (refreshed only on use)");
	}
	return discoverRoster(credentials, options.signal);
}

/** One `fetchAvailableModels` with `credentials`; the account's roster, its routing and wire profiles recorded. */
async function discoverRoster(credentials: ParsedCredentials, signal: AbortSignal | undefined): Promise<AntigravityModelConfig[]> {
	const response = await fetchAntigravityDiscoveryResponse({
		token: credentials.accessToken,
		projectId: credentials.projectId,
		userTier: credentials.userTier,
		signal,
	});
	if (!response) throw new Error("google-antigravity discovery failed");
	if ("rejectedStatus" in response) {
		throw new Error(`google-antigravity discovery rejected the credential (${response.rejectedStatus})`);
	}
	const roster = buildDiscoveredRoster(response.payload, response.endpoint);
	recordDiscovery(antigravityAccountKey(credentials), roster.routing, roster.profiles);
	return roster.models;
}
