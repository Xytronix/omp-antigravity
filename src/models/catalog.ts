/**
 * Model metadata for google-antigravity: the bundled rows
 * (`static-models.json`), the
 * reviewed effort-variant table (`collapse-table.json`), and the per-model wire
 * traits resolved from class and provider rules. omp 19.8.2 ships none of
 * it, so the extension carries it.
 */
import type { Api, Model, ThinkingConfig } from "@oh-my-pi/pi-ai/types";
import type { VariantCollapseTable, VariantFamilyTemplate } from "@oh-my-pi/pi-catalog/compat/collapse";
import { compareRevision, parseRevision, revisionSatisfies } from "@oh-my-pi/pi-catalog/compat/revision";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import type { AntigravityModelWireProfile } from "../client-identity";
import { PROVIDER_ID } from "../constants";
import tableJson from "./collapse-table.json";
import staticRowsJson from "./static-models.json";

export type EffortKey = "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "off";

/** One bundled catalog row: host model fields plus the wire facts the transport needs. */
export interface StaticModelRow {
	id: string;
	name: string;
	kind?: string;
	reasoning: boolean;
	thinking?: ThinkingConfig;
	input: ProviderModelConfig["input"];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
	requestModelId?: string;
	wireProfiles?: Record<string, AntigravityModelWireProfile>;
	promptCache?: { short?: number };
	supportsTools?: boolean;
	/**
	 * Served on paid plans only (Gemini 4 Neon, Carbon, Hydrogen). Listed until
	 * an account's roster is first fetched, which then decides, as omp's
	 * antigravity-cli lists them; never registered, so a roster without them
	 * drops them.
	 */
	paidPlan?: boolean;
}

/** Every bundled row: model references, wire seeds, and the list shown before any roster was fetched. */
export const STATIC_ROWS = staticRowsJson as unknown as readonly StaticModelRow[];

/** The rows registered with the provider, which omp keeps listed whatever a roster says. */
export const REGISTERED_ROWS = STATIC_ROWS.filter(row => !row.paidPlan);

/** Model rows `registerProvider` accepts, plus the catalog fields custom models also carry at runtime. */
export type AntigravityModelConfig = ProviderModelConfig & {
	baseUrl?: string;
	imageCountBudget?: number;
	promptCache?: { short?: number };
	supportsTools?: boolean;
	/** Built-in api whose request format the model takes; an omp without the field ignores it, as the next one. */
	wireApi?: Api;
	isProviderDefault?: boolean;
};

interface SerializedPattern {
	__re: string;
	flags: string;
}

/** The reviewed google-antigravity collapse table, with its template patterns rebuilt. */
export const COLLAPSE_TABLE: VariantCollapseTable = (() => {
	const raw = tableJson as unknown as {
		families: VariantCollapseTable["families"];
		templates?: Array<Omit<VariantFamilyTemplate, "pattern"> & { pattern: SerializedPattern }>;
	};
	return {
		families: raw.families,
		templates: raw.templates?.map(template => ({
			...template,
			pattern: new RegExp(template.pattern.__re, template.pattern.flags),
		})),
	};
})();

export type Family = VariantCollapseTable["families"][number];

function templateFamilyFor(id: string): Family | undefined {
	for (const template of COLLAPSE_TABLE.templates ?? []) {
		const match = template.pattern.exec(id);
		const rev = match?.slice(1).find(group => group !== undefined);
		if (!rev) continue;
		const revision = parseRevision(rev);
		if (template.revision && (!revision || !revisionSatisfies(revision, template.revision))) continue;
		return JSON.parse(JSON.stringify(template.family).replaceAll("{rev}", rev)) as Family;
	}
	return undefined;
}

/** Reviewed family that claims `id` as a member (or that a template instantiates for it). */
export function familyForWireId(id: string): Family | undefined {
	return COLLAPSE_TABLE.families.find(family => family.members.includes(id)) ?? templateFamilyFor(id);
}

/**
 * Whether `wireModelId` is a tier SKU of a family that routes different efforts
 * to distinct sibling SKUs: the SKU, not the effort, fixes its thinking
 * strength. `discovered` is the effort routing kept for the model, which
 * decides for a family discovery derived from the roster.
 */
export function isTierVariantWireId(wireModelId: string, discovered?: Partial<Record<EffortKey, string>>): boolean {
	const wireId = wireModelId.trim();
	const routing = familyForWireId(wireId)?.routing ?? discovered;
	if (!routing) return false;
	const tiers = new Set<string>();
	for (const [key, target] of Object.entries(routing)) {
		if (key !== "off" && target !== undefined) tiers.add(target);
	}
	return tiers.size > 1 && tiers.has(wireId);
}

/** Wire facts resolved per model from its class, family, and revision. */
export interface ModelTraits {
	class: string;
	family?: string;
	revision?: string;
	legacyParametersSchema: boolean;
	dropUnsignedThinking: boolean;
	flashStreamLeakWorkaround: boolean;
	maxImageDimension?: number;
	maxImagePayloadBytes?: number;
	streamFirstEventTimeoutMs?: number;
	supportsFunctionPartId: boolean;
	multimodalFunctionResponse: boolean;
	requiresSkipThoughtSignatureOnFirstFunctionCall: boolean;
	supportsSamplingParams: boolean;
	imageCountBudget?: number;
	promptCache?: { short: number };
}

function revisionBelow(revision: string | undefined, bound: string): boolean {
	const parsed = revision === undefined ? undefined : parseRevision(revision);
	const limit = parseRevision(bound);
	return parsed !== undefined && limit !== undefined && compareRevision(parsed, limit) < 0;
}

/** Gemini ids that name no version, by the generation they belong to: Helium succeeds Gemini 4 Hydrogen. */
const UNVERSIONED_GEMINI_REVISIONS: Readonly<Record<string, string>> = { "gemini-helium": "4" };

export function modelTraits(modelId: string): ModelTraits {
	const identity = classifyModel(PROVIDER_ID, modelId);
	const isClaude = identity.class === "anthropic";
	const isGemini = identity.class === "gemini";
	const logicalId = identity.logicalId ?? modelId;
	const revision =
		identity.revision ??
		(isGemini && Object.hasOwn(UNVERSIONED_GEMINI_REVISIONS, logicalId) ? UNVERSIONED_GEMINI_REVISIONS[logicalId] : undefined);
	const gemini3 = isGemini && revision !== undefined && !revisionBelow(revision, "3");
	const flash = isGemini && identity.family === "flash";
	return {
		class: identity.class,
		family: identity.family,
		revision,
		legacyParametersSchema: isClaude,
		dropUnsignedThinking: isClaude,
		flashStreamLeakWorkaround: flash,
		maxImageDimension: isClaude ? 8000 : undefined,
		maxImagePayloadBytes: isClaude ? 5_242_880 : undefined,
		streamFirstEventTimeoutMs: flash ? 60_000 : undefined,
		// agy 1.6.1 sends the call id on Gemini's function calls and responses too (captured).
		supportsFunctionPartId: true,
		multimodalFunctionResponse: gemini3,
		requiresSkipThoughtSignatureOnFirstFunctionCall: gemini3,
		supportsSamplingParams: !(isClaude && !revisionBelow(identity.revision, "5")),
		imageCountBudget: isClaude ? 20 : undefined,
		promptCache: isClaude ? { short: 300 } : undefined,
	};
}

const FOUR_EFFORTS = ["minimal", "low", "medium", "high"] as ThinkingConfig["efforts"];

/**
 * Thinking surface for a discovered id with no reviewed row or family, from the
 * provider rules: Flash 3.x below 3.6 budget-with-suppression, Flash
 * 3.6+ and Flash-Lite 3.5+ level-with-required-effort, other Gemini 3+ level,
 * everything else the four-effort budget ladder.
 */
export function fallbackThinking(modelId: string): ThinkingConfig {
	const traits = modelTraits(modelId);
	const atLeast = (floor: string) => traits.revision !== undefined && !revisionBelow(traits.revision, floor);
	if (traits.class === "gemini") {
		if (traits.family === "flash" && atLeast("3") && !atLeast("3.6")) {
			return {
				mode: "budget",
				efforts: FOUR_EFFORTS,
				effortBudgets: { high: 10000, low: 1000, medium: 4000, minimal: 1000 },
				suppressWhenOff: true,
			} as ThinkingConfig;
		}
		if ((traits.family === "flash" && atLeast("3.6")) || (traits.family === "lite" && atLeast("3.5"))) {
			return { mode: "google-level", efforts: FOUR_EFFORTS, requiresEffort: true } as ThinkingConfig;
		}
		if (atLeast("3")) return { mode: "google-level", efforts: FOUR_EFFORTS } as ThinkingConfig;
	}
	return { mode: "budget", efforts: FOUR_EFFORTS } as ThinkingConfig;
}

/** Ids every request to which answers with a retirement notice. */
export const EXCLUDED_MODEL_IDS: Readonly<Record<string, true>> = { "gemini-3.5-flash": true, "gemini-3-flash": true };
/** Roster ids that are image-generation SKUs listed beside chat models. */
export const IMAGE_MODEL_IDS: Readonly<Record<string, true>> = {
	"gemini-3-pro-image": true,
	"gemini-3.1-flash-image": true,
	"gemini-nano-banana-3": true,
};

/** The model omp starts a new session on when it picks this provider itself. */
const DEFAULT_MODEL_ID = "gemini-3.1-pro";

/** Register-time shape of a row: image SKUs ride the Gemini image api (its kind), chat rows the extension api. */
export function toModelConfig(row: StaticModelRow): AntigravityModelConfig {
	const traits = modelTraits(row.id);
	const image = row.kind === "image";
	return {
		id: row.id,
		name: row.name,
		// omp sizes, counts and attaches media for a chat row as for Gemini's own api, whose request parts this one shares.
		...(image ? { api: "google-generative-ai" as Api, kind: "image" as Model["kind"] } : { wireApi: "google-generative-ai" as Api }),
		...(row.id === DEFAULT_MODEL_ID ? { isProviderDefault: true } : {}),
		reasoning: row.reasoning,
		...(row.thinking ? { thinking: row.thinking } : {}),
		input: row.input,
		cost: row.cost,
		contextWindow: row.contextWindow,
		maxTokens: row.maxTokens,
		...(traits.imageCountBudget !== undefined ? { imageCountBudget: traits.imageCountBudget } : {}),
		...(row.promptCache ? { promptCache: row.promptCache } : {}),
		...(row.supportsTools === false ? { supportsTools: false } : {}),
	};
}
