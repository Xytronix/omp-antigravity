/**
 * Account roster discovery: `fetchAvailableModels` on the
 * daily Cloud Code Assist host; each row's request constants (model enum,
 * fixed output cap, SKU thinking) are kept per account; effort-tier SKUs
 * collapse to logical ids through the reviewed table, and Gemini SKUs it does
 * not claim through families derived from the roster; a missing capability flag
 * reads as unknown and takes the bundled row's value.
 */
import type { Api, ModelSpec, ThinkingConfig } from "@oh-my-pi/pi-ai/types";
import { collapseVariants } from "@oh-my-pi/pi-catalog/compat/collapse";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { logger } from "@oh-my-pi/pi-utils";
import { type } from "@oh-my-pi/omptype";
import { type AntigravityModelWireProfile, antigravityHeaders, ensureAntigravityVersion } from "../client-identity";
import { ANTIGRAVITY_DAILY_ENDPOINT, PROVIDER_API, PROVIDER_ID } from "../constants";
import { providerCooldowns } from "../cooldown";
import { googleFetch } from "../google-http";
import { antigravityAccountKey, type ParsedCredentials, parseAntigravityCredentials } from "../credentials";
import type { SessionRefresh } from "../session-refresh";
import {
	type AntigravityModelConfig,
	COLLAPSE_TABLE,
	EXCLUDED_MODEL_IDS,
	type Family,
	fallbackThinking,
	familyForWireId,
	IMAGE_MODEL_IDS,
	STATIC_ROWS,
	type StaticModelRow,
	toModelConfig,
} from "./catalog";
import { type ModelRouting, recordDiscovery, rosterEverFetched } from "./wire-state";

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
/** Efforts a tier SKU can serve, lowest first. */
const TIERS = ["low", "medium", "high", "xhigh"] as const;
type Tier = (typeof TIERS)[number];
/** A Gemini SKU serving one thinking level; `-tiered` twins repeat the plain SKU's display name. */
const TIER_SKU = /^(gemini-.+?)(-tiered)?-(low|medium|high|xhigh)$/;
/** The tier a SKU's display name ends in, e.g. `Gemini Helium (High)`. */
const TIER_LABEL = /\s*\((?:low|medium|high|x-?high|extra[ -]high)\)\s*$/i;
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
 * `fetchAvailableModels` body: `{project}` alone (ANTIGRAVITY_PROJECT_ID wins),
 * as agy 1.6.1 sends it for every plan; omitted when no project is known.
 */
export function buildAntigravityFetchModelsBody(projectId: string | undefined): Record<string, unknown> {
	const project = process.env.ANTIGRAVITY_PROJECT_ID || projectId;
	return project ? { project } : {};
}

export type DiscoveryResponse =
	| { payload: AntigravityDiscoveryApiResponse; endpoint: string }
	| { rejectedStatus: 401 | 403 };

/** One roster fetch across the endpoints; `null` is a transient or malformed failure. */
export async function fetchAntigravityDiscoveryResponse(options: {
	token: string;
	projectId?: string;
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
			headers: antigravityHeaders(options.token),
			body: JSON.stringify(buildAntigravityFetchModelsBody(options.projectId)),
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

const contextWindowOf = (model: AntigravityDiscoveryApiModel): number =>
	model.maxTokens && model.maxTokens > 0 ? model.maxTokens : DEFAULT_CONTEXT_WINDOW;
const maxTokensOf = (model: AntigravityDiscoveryApiModel): number =>
	model.maxOutputTokens && model.maxOutputTokens > 0 ? model.maxOutputTokens : DEFAULT_MAX_TOKENS;

const warned = new Set<string>();

/** Log `message` with the SKUs it concerns, once per process. */
function warnOnce(message: string, skus: readonly string[]): void {
	if (skus.length === 0 || warned.has(message)) return;
	warned.add(message);
	logger.warn(`omp-antigravity: ${message}: ${skus.join(", ")}`);
}

interface TierGroup {
	first: AntigravityDiscoveryApiModel;
	/** Every SKU advertises the level its suffix names, and all share one context window and output cap. */
	consistent: boolean;
	plain: Partial<Record<Tier, string>>;
	tiered: Partial<Record<Tier, string>>;
}

/**
 * Families of the listed Gemini tier SKUs the reviewed table does not claim, so
 * a new model needs no table entry. A plain SKU serves its level ahead of its
 * `-tiered` twin, which is then a member no effort routes to.
 */
function deriveTierFamilies(listed: ReadonlyMap<string, AntigravityDiscoveryApiModel>): Family[] {
	const reviewedIds = new Set<string>();
	const groups = new Map<string, TierGroup>();
	for (const [id, model] of listed) {
		const reviewed = familyForWireId(id);
		if (reviewed) {
			reviewedIds.add(reviewed.id);
			continue;
		}
		const match = TIER_SKU.exec(id);
		if (!match) continue;
		const base = match[1]!;
		const tier = match[3] as Tier;
		let group = groups.get(base);
		if (!group) {
			group = { first: model, consistent: true, plain: {}, tiered: {} };
			groups.set(base, group);
		}
		const level = model.thinkingLevel === undefined ? undefined : THINKING_LEVELS[model.thinkingLevel];
		group.consistent &&=
			level?.toLowerCase() === tier &&
			contextWindowOf(model) === contextWindowOf(group.first) &&
			maxTokensOf(model) === maxTokensOf(group.first);
		// Ids are unique, so a lane holds at most one SKU per level.
		group[match[2] ? "tiered" : "plain"][tier] = id;
	}

	const families: Family[] = [];
	const ungrouped: string[] = [];
	for (const [base, { consistent, plain, tiered }] of groups) {
		const efforts = TIERS.filter(tier => plain[tier] ?? tiered[tier]);
		if (!consistent || efforts.length < 2 || listed.has(base) || reviewedIds.has(base)) {
			ungrouped.push(...Object.values(plain), ...Object.values(tiered));
			continue;
		}
		const routing = { ...tiered, ...plain };
		const routed = efforts.map(tier => routing[tier]!);
		families.push({
			id: base,
			name: listed.get(routed[0]!)?.displayName?.replace(TIER_LABEL, "") || base,
			// Lowest level first: the first member is the default SKU.
			members: [...routed, ...Object.values(tiered).filter(id => !routed.includes(id))],
			routing,
			thinking: { mode: "google-level", efforts: efforts as unknown as ThinkingConfig["efforts"], requiresEffort: true },
		});
	}
	warnOnce("Gemini tier SKUs listed one by one, they form no consistent family", ungrouped);
	return families;
}

export interface DiscoveredRoster {
	models: AntigravityModelConfig[];
	routing: Record<string, ModelRouting>;
	profiles: Record<string, AntigravityModelWireProfile>;
}

/** Roster payload → registered rows, routing, and per-SKU wire profiles. */
export function buildDiscoveredRoster(payload: AntigravityDiscoveryApiResponse, endpoint: string): DiscoveredRoster {
	const listed = new Map<string, AntigravityDiscoveryApiModel>();
	for (const [modelId, model] of Object.entries(payload.models ?? {})) {
		if (Object.hasOwn(DISCOVERY_DENYLIST, modelId) || Object.hasOwn(EXCLUDED_MODEL_IDS, modelId)) continue;
		// Rows the backend marks unavailable 404 on inference; agy hides them too, but offers `isInternal` rows.
		if (model.disabled === true) continue;
		listed.set(modelId, model);
	}
	const derived = deriveTierFamilies(listed);
	const profiles: Record<string, AntigravityModelWireProfile> = {};
	const specs: ModelSpec<Api>[] = [];
	const unknownLevels: string[] = [];
	for (const [modelId, model] of listed) {
		if (model.thinkingLevel !== undefined && THINKING_LEVELS[model.thinkingLevel] === undefined) {
			unknownLevels.push(`${modelId} (${model.thinkingLevel})`);
		}
		const family = familyForWireId(modelId) ?? derived.find(candidate => candidate.members.includes(modelId));
		const familyId = family?.id ?? modelId;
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
			contextWindow: contextWindowOf(model),
			maxTokens: maxTokensOf(model),
		} as ModelSpec<Api>);
	}
	warnOnce("the roster advertises thinking levels this version does not know", unknownLevels);
	// The reviewed table first, then the derived families, then the host's automatic `X`/`X-thinking` pairing.
	const reviewed = collapseVariants(specs, { table: COLLAPSE_TABLE });
	const collapsed = collapseVariants(collapseVariants(reviewed, { table: { families: derived } }));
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
		const cost = reference?.cost ?? peerCost(spec.id) ?? spec.cost;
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

/**
 * `fetchDynamicModels` for the provider. omp 19.8.2 peeks the key without the
 * provider's `getApiKey`, so discovery gets the bare stored access token, which
 * names no project, or nothing once that token expired.
 *
 * While an omp session in this process uses the provider, discovery uses that
 * session's stored login instead (project and tier included), as stored:
 * `session` keeps its token fresh. With `OMP_ANTIGRAVITY_REFRESH=always` the
 * stored login is refreshed first through the host when due, in any session.
 *
 * Whenever discovery may not fetch (a bare token while no session uses the
 * provider, a missing or expired token, a cooling provider, checked before any
 * request, a refresh included) it sends nothing. Until any roster was fetched
 * on this machine it returns the bundled rows, paid-plan ones included, as
 * omp's antigravity-cli lists them. After that it throws, as a 401/403 or a
 * transient failure does: omp then keeps the roster it last fetched (an
 * account's Neon included) and retries later. Only a fetch that succeeds
 * replaces the list, so a roster without the paid-plan rows drops them.
 */
export async function fetchAntigravityModels(
	apiKey: string | undefined,
	options: { signal?: AbortSignal; session?: SessionRefresh } = {},
): Promise<AntigravityModelConfig[]> {
	let credentials: ParsedCredentials;
	try {
		const key = (await options.session?.discoveryKey(apiKey, options.signal)) ?? apiKey;
		if (!key) throw new Error("google-antigravity discovery skipped: no login");
		if (!key.trimStart().startsWith("{")) throw new Error("google-antigravity discovery skipped: no session uses the provider");
		credentials = parseAntigravityCredentials(key);
		providerCooldowns.assertReady(PROVIDER_ID);
		if (credentials.expiresAt !== undefined && credentials.expiresAt <= Date.now()) {
			throw new Error("google-antigravity discovery skipped: access token expired (refreshed on use)");
		}
	} catch (error) {
		if (!rosterEverFetched()) return STATIC_ROWS.map(toModelConfig);
		throw error;
	}
	const models = await discoverRoster(credentials, options.signal);
	options.session?.rosterFetched(credentials.accessToken);
	return models;
}

/** One `fetchAvailableModels` with `credentials`; the account's roster, its routing and wire profiles recorded. */
async function discoverRoster(credentials: ParsedCredentials, signal: AbortSignal | undefined): Promise<AntigravityModelConfig[]> {
	const response = await fetchAntigravityDiscoveryResponse({
		token: credentials.accessToken,
		projectId: credentials.projectId,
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
