/**
 * Cloud Code Assist failure classification.
 *
 * Google answers a request it refuses on client-fingerprint grounds with a bare
 * 429 `RESOURCE_EXHAUSTED`: no `Retry-After`, no `error.details`, no quota-reset
 * text. Rotating that refusal through an account pool exposes every account to
 * it, and bans follow. A 429 is treated as a real quota limit only when it says
 * so; anything else is an unattributed refusal that fails on the account that
 * received it.
 *
 * The host (stock omp) classifies errors by HTTP status and message text: a 429
 * status, a parseable status number in the text, or quota/usage wording makes
 * it rotate the credential or retry. An unattributed refusal is therefore
 * surfaced as a `content-blocked` provider error with no status and a message
 * free of status numbers and quota wording, which the host treats as terminal.
 */
import * as AIError from "@oh-my-pi/pi-ai/error";
import { extractRetryHint } from "@oh-my-pi/pi-utils";
import { PROVIDER_ID } from "./constants";
import { hostRanksAccounts } from "./ranking";

/** Leads the message of every unattributed refusal; also the marker {@link isUnattributedRejection} reads. */
export const UNATTRIBUTED_REJECTION_PREFIX =
	"Cloud Code Assist refused this request without naming a quota; omp-antigravity does not retry it or move it to another account";

const GOOGLE_RPC_ERROR_INFO_TYPE = "type.googleapis.com/google.rpc.ErrorInfo";
const GOOGLE_RPC_QUOTA_FAILURE_TYPE = "type.googleapis.com/google.rpc.QuotaFailure";
const GOOGLE_RPC_RETRY_INFO_TYPE = "type.googleapis.com/google.rpc.RetryInfo";
const ANTIGRAVITY_QUOTA_RESET_PATTERN = /quota will reset|exhausted your capacity/i;
// Cloud Code Assist's structured reset stamp also counts as retry timing.
const GOOGLE_RPC_RESET_TIMESTAMP_PATTERN =
	/"quotaResetTimeStamp":\s*"([0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z)"/i;
/** `google.rpc.ErrorInfo` reasons that name a quota or capacity limit. */
const GOOGLE_RPC_QUOTA_REASONS: Record<string, true> = {
	QUOTA_EXHAUSTED: true,
	RATE_LIMIT_EXCEEDED: true,
	INSUFFICIENT_G1_CREDITS_BALANCE: true,
	MODEL_CAPACITY_EXHAUSTED: true,
	MODEL_CAPACITY_EXCEEDED: true,
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** Parse the JSON object embedded in an error body or message. */
export function parseJsonBody(text: string): Record<string, unknown> | undefined {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end < start) return undefined;
	try {
		return asRecord(JSON.parse(text.slice(start, end + 1)));
	} catch {
		return undefined;
	}
}

/** Whether a Google RPC error body names its limit: RetryInfo, QuotaFailure, or a known ErrorInfo reason. */
function hasGoogleRpcQuotaDetail(body: string): boolean {
	const details = asRecord(parseJsonBody(body)?.error)?.details;
	if (!Array.isArray(details)) return false;
	return details.some(value => {
		const detail = asRecord(value);
		const type = detail?.["@type"];
		if (type === GOOGLE_RPC_RETRY_INFO_TYPE || type === GOOGLE_RPC_QUOTA_FAILURE_TYPE) return true;
		return (
			type === GOOGLE_RPC_ERROR_INFO_TYPE &&
			typeof detail?.reason === "string" &&
			Object.hasOwn(GOOGLE_RPC_QUOTA_REASONS, detail.reason.trim().toUpperCase())
		);
	});
}

/**
 * Whether a Google Antigravity 429 fails to identify a quota. A 429 is a quota
 * limit only when it says so: retry timing (a `Retry-After` header or a body
 * retry hint), a `RetryInfo` / `QuotaFailure` detail, an `ErrorInfo` reason in
 * the known quota set, or the daily-quota text ("quota will reset",
 * "exhausted your capacity").
 */
export function isUnattributedAntigravity429(
	provider: string | undefined,
	status: number | undefined,
	headers: Headers | undefined,
	body: string,
): boolean {
	if (provider !== PROVIDER_ID || status !== 429) return false;
	if (extractRetryHint(headers, body) !== undefined) return false;
	if (GOOGLE_RPC_RESET_TIMESTAMP_PATTERN.test(body)) return false;
	if (ANTIGRAVITY_QUOTA_RESET_PATTERN.test(body)) return false;
	return !hasGoogleRpcQuotaDetail(body);
}

/** Whether an error, an assistant message, or a message string reports an unattributed refusal. */
export function isUnattributedRejection(error: unknown): boolean {
	if (typeof error === "string") return error.includes(UNATTRIBUTED_REJECTION_PREFIX);
	if (!error || typeof error !== "object") return false;
	if ("message" in error && typeof error.message === "string" && error.message.includes(UNATTRIBUTED_REJECTION_PREFIX)) {
		return true;
	}
	return "errorMessage" in error && typeof error.errorMessage === "string"
		? error.errorMessage.includes(UNATTRIBUTED_REJECTION_PREFIX)
		: false;
}

/** Terminal, status-free error for a refusal the host must neither retry nor rotate. */
export function terminalRefusalError(message: string): AIError.ProviderResponseError {
	return new AIError.ProviderResponseError(message, { provider: PROVIDER_ID, kind: "content-blocked" });
}

/**
 * The one constructor for every Cloud Code Assist failure status (first
 * response, long-generation resume, empty-stream replay, in-stream error
 * chunk). An unattributed 429 becomes a {@link terminalRefusalError} carrying
 * {@link UNATTRIBUTED_REJECTION_PREFIX} and none of the response text (the
 * bare body's quota wording would make the host rotate it); every other
 * status keeps the host's `GoogleApiError` with status and headers, so real
 * quota limits, auth failures, and transient errors behave as they do for any
 * provider. On a host that does not rank accounts by Antigravity's per-family
 * quota counters (`ranking.ts`), a real quota 429 is marked model-scoped
 * (`markModelScopedLimit`): the host then blocks only that model on the
 * account instead of the whole account, the closest equivalent there.
 */
export function cloudCodeAssistError(
	provider: string,
	status: number,
	headers: Headers | undefined,
	body: string,
	message: string,
	onUnattributed?: () => string | undefined,
): Error {
	if (isUnattributedAntigravity429(provider, status, headers, body)) {
		const note = onUnattributed?.();
		return terminalRefusalError(`${UNATTRIBUTED_REJECTION_PREFIX}.${note ? ` ${note}` : ""}`);
	}
	const error = new AIError.GoogleApiError(message, status, headers ? { headers } : undefined);
	return provider === PROVIDER_ID ? scopeQuotaError(error, status) : error;
}

/** Marks a quota 429 model-scoped where the host does not know this provider's counters. */
export function scopeQuotaError<E extends Error>(error: E, status: number): E {
	return status === 429 && !hostRanksAccounts() ? AIError.markModelScopedLimit(error) : error;
}
