/**
 * Account choice among several signed-in accounts, by the counters `usage.ts` reports: the account with the most
 * allowance left on the counter the requested model draws from serves it, and a spent counter blocks only its own
 * models on that account. An omp without the `ranking` registration field never calls it.
 */
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { DAY_MS, PROVIDER_ID, QUOTA_SUMMARY_SOURCE } from "./constants";

interface RankingContext {
	modelId?: string;
}

/** The part of omp's `CredentialRankingStrategy` this provider implements; omp releases before `ranking` export the same type. */
export interface AntigravityRanking {
	findWindowLimits(report: UsageReport, context?: RankingContext): { primary?: UsageLimit };
	scopeLimits(report: UsageReport, context?: RankingContext): UsageLimit[];
	blockScope(context?: RankingContext): string;
	healableBlockScopes(report: UsageReport): { blockScope: string; limits: UsageLimit[] }[];
	windowDefaults: { primaryMs: number; secondaryMs: number };
}

/** Counter by a part of the model id, first match wins: Gemini 4 Argon has its own weekly bucket beside Gemini's. */
const COUNTERS: readonly (readonly [idPart: string, counter: string])[] = [
	["claude-", "anthropic"],
	["gemini-4-argon", "google-argon"],
	["gemini-", "google"],
	["gemma-", "google"],
	["tab_", "google"],
	["gpt-", "openai"],
	["openai/", "openai"],
];

/** The quota counter `modelId` draws from. */
export function counterForModel(modelId: string | undefined): string | undefined {
	return modelId ? COUNTERS.find(([idPart]) => modelId.includes(idPart))?.[1] : undefined;
}

function counterLimits(report: UsageReport, counter: string): UsageLimit[] {
	const prefix = `${PROVIDER_ID}:${counter}:`;
	return report.limits.filter(limit => limit.id.toLowerCase().startsWith(prefix));
}

/**
 * The limits gating the context's model. A quota summary without an Argon bucket leaves Argon unconstrained; the
 * model-catalog fallback cannot tell the buckets apart and offers the shared Google counter. Without a known counter
 * nothing is gated, so one spent family never blocks the whole account.
 */
function scopeLimits(report: UsageReport, context?: RankingContext): UsageLimit[] {
	const counter = counterForModel(context?.modelId);
	if (!counter) return [];
	const own = counterLimits(report, counter);
	if (own.length > 0) return own;
	if (counter !== "google-argon") return counterLimits(report, "default");
	return report.metadata?.quotaSource === QUOTA_SUMMARY_SOURCE ? own : counterLimits(report, "google");
}

let called = false;

/** Whether this omp ranks accounts with {@link antigravityRanking}; it asks for the block scope before every request. */
export function hostRanksAccounts(): boolean {
	return called;
}

/** Drop the record that the host ranks accounts; tests only. */
export function resetHostRankingForTest(): void {
	called = false;
}

export const antigravityRanking: AntigravityRanking = {
	// Reports list the most used counter first. No `secondary`: omp compares it before `primary`, which would prefer an
	// account at 95% of the daily window over one with more left in its tightest window.
	findWindowLimits(report, context) {
		const limits = counterForModel(context?.modelId) ? scopeLimits(report, context) : report.limits;
		return { primary: limits[0] };
	},
	scopeLimits,
	// Always a scope: without one omp blocks the account for every model.
	blockScope(context) {
		called = true;
		return `counter:${counterForModel(context?.modelId) ?? "unknown"}`;
	},
	// A refusal can name the weekly reset while Google restores the quota days earlier; the next report with allowance
	// left lifts the block. A report without an Argon bucket vouches for Argon through the shared Google counter.
	healableBlockScopes(report) {
		const counters = new Set(["google-argon"]);
		for (const limit of report.limits) {
			const counter = limit.id.split(":")[1];
			if (counter) counters.add(counter.toLowerCase());
		}
		return [...counters]
			.map(counter => {
				const own = counterLimits(report, counter);
				const limits = counter === "google-argon" && own.length === 0 ? counterLimits(report, "google") : own;
				return { blockScope: `counter:${counter}`, limits };
			})
			.filter(scope => scope.limits.length > 0);
	},
	// For counters of the model-catalog fallback that name no window.
	windowDefaults: { primaryMs: DAY_MS, secondaryMs: DAY_MS },
};
