/**
 * `streamSimple` for the extension api: simple option mapping in front of
 * {@link streamAntigravity}.
 * Effort picks the thinking level or budget and, for collapsed effort-tier
 * families, the wire SKU; thinking-off explicitly suppresses thinking on models
 * whose server default would otherwise think and bill.
 */
import { mapGoogleToolChoice } from "@oh-my-pi/pi-ai";
import type { Api, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { StandardEffort } from "@oh-my-pi/pi-catalog/effort";
import {
	defaultSupportedEffort,
	GOOGLE_THINKING_BUDGETS,
	mapEffortToGoogleThinkingLevel,
	requireSupportedEffort,
	resolveWireModelId,
} from "@oh-my-pi/pi-catalog/model-thinking";
import { modelTraits } from "../models/catalog";
import { routingFor } from "../models/wire-state";
import { type GoogleGeminiCliOptions, streamAntigravity } from "./stream";

const MIN_OUTPUT_TOKENS = 1024;
/** Fallback total output cap for models whose catalog entry has no maxTokens. */
const OUTPUT_CAP_WHEN_UNKNOWN = 64_000;

type Effort = Parameters<typeof requireSupportedEffort>[1];

function toStandardEffort(effort: Effort): StandardEffort {
	if (effort === ("persistent" as Effort)) {
		throw new Error("Persistent reasoning is not supported on google-antigravity");
	}
	return effort as StandardEffort;
}

function maxTokensWithThinkingBudget(base: number | undefined, modelMax: number | null, budget: number): number {
	const uncapped = base === undefined ? OUTPUT_CAP_WHEN_UNKNOWN : base + budget;
	return Math.min(uncapped, modelMax ?? Number.POSITIVE_INFINITY);
}

/** Thinking spend that sizes Google's `maxOutputTokens` (Gemini counts thinking against it). */
function thinkingHeadroom(
	model: Model<Api>,
	effort: StandardEffort,
	custom?: SimpleStreamOptions["thinkingBudgets"],
): number {
	const configured = custom?.[effort];
	if (configured !== undefined && configured > 0) return configured;
	const catalog = model.thinking?.effortBudgets?.[effort];
	return catalog !== undefined && catalog > 0 ? catalog : GOOGLE_THINKING_BUDGETS[effort];
}

/** The host model with the routing the extension keeps (`requestModelId`, effort routing). */
function withRouting(model: Model<Api>): Model<Api> {
	const routing = routingFor(model.id);
	if (!routing) return model;
	return {
		...model,
		...(routing.requestModelId ? { requestModelId: routing.requestModelId } : {}),
		...(model.thinking && routing.effortRouting ? { thinking: { ...model.thinking, effortRouting: routing.effortRouting } } : {}),
	};
}

export function mapAntigravityOptions(hostModel: Model<Api>, options: SimpleStreamOptions = {}): GoogleGeminiCliOptions {
	const model = withRouting(hostModel);
	const traits = modelTraits(model.id);
	const base: GoogleGeminiCliOptions = {
		...options,
		// Claude 5.x on this wire refuses sampling knobs.
		...(traits.supportsSamplingParams ? {} : { temperature: undefined, topP: undefined, topK: undefined, presencePenalty: undefined }),
		apiKey: typeof options.apiKey === "string" ? options.apiKey : undefined,
		maxTokens: options.maxTokens ?? model.maxTokens ?? undefined,
		toolChoice: mapGoogleToolChoice(options.toolChoice),
	};
	const disabled = options.disableReasoning === true || options.forceReasoningOff === true;
	const reasoning =
		options.reasoning ?? (!disabled && model.thinking?.requiresEffort ? defaultSupportedEffort(model) : undefined);
	if (reasoning && model.reasoning && !disabled) {
		const effort = toStandardEffort(requireSupportedEffort(model, reasoning as Effort));
		if (model.thinking?.mode === "google-level") {
			return {
				...base,
				// Caller's maxTokens is desired output; Gemini counts thinking against the cap.
				maxTokens:
					base.maxTokens === undefined
						? undefined
						: maxTokensWithThinkingBudget(base.maxTokens, model.maxTokens, thinkingHeadroom(model, effort, options.thinkingBudgets)),
				requestModelId: resolveWireModelId(model, effort),
				thinking: { enabled: true, level: mapEffortToGoogleThinkingLevel(effort, model) },
			};
		}
		let budget = options.thinkingBudgets?.[effort] ?? model.thinking?.effortBudgets?.[effort] ?? GOOGLE_THINKING_BUDGETS[effort];
		const maxTokens = maxTokensWithThinkingBudget(base.maxTokens, model.maxTokens, budget);
		if (maxTokens <= budget) budget = Math.max(0, maxTokens - MIN_OUTPUT_TOKENS);
		if (budget > 0) {
			return {
				...base,
				maxTokens,
				requestModelId: resolveWireModelId(model, effort),
				thinking: { enabled: true, budgetTokens: budget },
			};
		}
		// Budget clamped to zero: fall through to the thinking-off path.
	}
	const thinking: GoogleGeminiCliOptions["thinking"] = { enabled: false };
	if (model.reasoning && model.thinking?.suppressWhenOff) {
		// CCA re-applies the per-id baked server default when the config is omitted.
		thinking.suppress = model.thinking.mode === "google-level" ? { level: "MINIMAL" } : { budget: 0 };
	}
	return { ...base, requestModelId: resolveWireModelId(model, undefined), thinking };
}

export function streamSimpleAntigravity(
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	return streamAntigravity(model, context, mapAntigravityOptions(model, options));
}
