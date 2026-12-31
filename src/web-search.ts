/**
 * Web search with Gemini's Google Search grounding through Cloud Code Assist, for omp's web search tool. The
 * request goes out like every other one: through the helper, with agy's headers, under the provider cooldown. A
 * refusal that names no quota ends the search on the account that received it.
 */
import { randomUUID } from "node:crypto";
import { fetchWithRetry, readSseJsonOrText } from "@oh-my-pi/pi-utils";
import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import { classifyProviderHttpError, searchReasoningEffort, withHardTimeout } from "@oh-my-pi/pi-coding-agent/web/search/providers/utils";
import { formatQuery, GOOGLE_QUERY_SYNTAX, parseSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search/query";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { resolveWireModelId } from "@oh-my-pi/pi-catalog/model-thinking";
import { ANTIGRAVITY_ENVELOPE_USER_AGENT, antigravityHeaders, ensureAntigravityVersion } from "./client-identity";
import { ANTIGRAVITY_DAILY_ENDPOINT, PROVIDER_ID } from "./constants";
import { providerCooldowns } from "./cooldown";
import { parseAntigravityCredentials } from "./credentials";
import { isUnattributedAntigravity429, scopeQuotaError, terminalRefusalError, UNATTRIBUTED_REJECTION_PREFIX } from "./errors";
import { googleFetch } from "./google-http";
import { hostRoot } from "./host-root";
import { scrubPromptText } from "./prompt-hygiene";
import { withRouting } from "./transport/stream-simple";

type WebSearch = NonNullable<ProviderConfig["webSearch"]>;
export type SearchParams = Parameters<WebSearch>[0];
export type SearchResponse = Awaited<ReturnType<WebSearch>>;

/** omp's id for Gemini grounding, which results and errors are reported under. */
const BACKEND = "gemini";
const MAX_ATTEMPTS = 4;
const BASE_DELAY_MS = 1000;
const RATE_LIMIT_BUDGET_MS = 5 * 60 * 1000;
const REDIRECT_TIMEOUT_MS = 5000;

interface GroundedResponse {
	candidates?: {
		content?: { parts?: { text?: string }[] };
		groundingMetadata?: {
			groundingChunks?: { web?: { uri?: string; title?: string } }[];
			groundingSupports?: { segment?: { text?: string }; groundingChunkIndices?: number[] }[];
			webSearchQueries?: string[];
		};
	}[];
	usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
	modelVersion?: string;
}

export function buildSearchRequest(params: SearchParams, projectId: string): Record<string, unknown> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const query = parsed.hasDirectives ? formatQuery(parsed, GOOGLE_QUERY_SYNTAX) : params.query;
	const effort = searchReasoningEffort(params.model, params.thinkingLevel);
	const generationConfig = {
		...(params.maxOutputTokens === undefined ? {} : { maxOutputTokens: params.maxOutputTokens }),
		...(params.temperature === undefined ? {} : { temperature: params.temperature }),
	};
	return {
		project: projectId,
		model: resolveWireModelId(withRouting(params.model), effort as Parameters<typeof resolveWireModelId>[1]),
		request: {
			contents: [{ role: "user", parts: [{ text: query }] }],
			tools: [
				{ googleSearch: params.googleSearch ?? {} },
				...(params.codeExecution === undefined ? [] : [{ codeExecution: params.codeExecution }]),
				...(params.urlContext === undefined ? [] : [{ urlContext: params.urlContext }]),
			],
			...(params.systemPrompt
				? { systemInstruction: { role: "user", parts: [{ text: scrubPromptText(params.systemPrompt.toWellFormed()) }] } }
				: {}),
			...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
		},
		userAgent: ANTIGRAVITY_ENVELOPE_USER_AGENT,
		requestId: `agent-${randomUUID()}`,
	};
}

/** What a failed search reports. An unattributed refusal is terminal, so omp does not repeat it on another account. */
function searchFailure(response: Response, text: string): Error {
	if (isUnattributedAntigravity429(PROVIDER_ID, response.status, response.headers, text)) {
		const until = providerCooldowns.trip(PROVIDER_ID, "Cloud Code Assist refused a web search without naming a quota");
		const note = until === undefined ? "" : ` ${PROVIDER_ID} requests are paused until ${new Date(until).toISOString()}.`;
		return terminalRefusalError(`${UNATTRIBUTED_REJECTION_PREFIX}.${note}`);
	}
	const error =
		classifyProviderHttpError(BACKEND, response.status, text) ??
		new SearchProviderError(BACKEND, `Gemini Cloud Code API error (${response.status}): ${text}`, response.status);
	return scopeQuotaError(error, response.status);
}

async function readGroundedAnswer(body: ReadableStream<Uint8Array>, model: string): Promise<SearchResponse> {
	let answer = "";
	const sources = new Map<string, SearchResponse["sources"][number]>();
	const citations: NonNullable<SearchResponse["citations"]> = [];
	const searchQueries = new Set<string>();
	let usage: SearchResponse["usage"];
	for await (const frame of readSseJsonOrText<{ response?: GroundedResponse }>(body)) {
		// A frame that is not JSON must not discard the grounded results of later ones.
		const data = typeof frame === "object" ? frame?.response : undefined;
		if (!data) continue;
		const candidate = data.candidates?.[0];
		for (const part of candidate?.content?.parts ?? []) answer += part.text ?? "";
		const grounding = candidate?.groundingMetadata;
		const chunks = grounding?.groundingChunks ?? [];
		for (const { web } of chunks) {
			if (web?.uri && !sources.has(web.uri)) sources.set(web.uri, { title: web.title ?? web.uri, url: web.uri });
		}
		for (const support of grounding?.groundingSupports ?? []) {
			for (const index of support.groundingChunkIndices ?? []) {
				const web = chunks[index]?.web;
				if (web?.uri) citations.push({ url: web.uri, title: web.title ?? web.uri, citedText: support.segment?.text });
			}
		}
		for (const query of grounding?.webSearchQueries ?? []) searchQueries.add(query);
		if (data.usageMetadata) {
			usage = {
				inputTokens: data.usageMetadata.promptTokenCount ?? 0,
				outputTokens: data.usageMetadata.candidatesTokenCount ?? 0,
				totalTokens: data.usageMetadata.totalTokenCount ?? 0,
			};
		}
		if (data.modelVersion) model = data.modelVersion;
	}
	return {
		provider: BACKEND,
		answer: answer || undefined,
		sources: [...sources.values()],
		citations: citations.length > 0 ? citations : undefined,
		searchQueries: searchQueries.size > 0 ? [...searchQueries] : undefined,
		usage,
		model,
	};
}

function isGroundingRedirect(url: string): boolean {
	const parsed = URL.parse(url);
	return parsed?.hostname === "vertexaisearch.cloud.google.com" && parsed.pathname.includes("/grounding-api-redirect");
}

/** The page behind one of Google's grounding links, or the link itself when it does not resolve. */
async function redirectTarget(link: string, signal: AbortSignal | undefined): Promise<string> {
	try {
		const response = await googleFetch(link, { method: "HEAD", redirect: "manual", signal: withHardTimeout(signal, REDIRECT_TIMEOUT_MS) });
		// The helper follows redirects and reports the address it ended at.
		const target = URL.parse(response.headers.get("location") ?? (response.url || link), link);
		return target?.protocol === "http:" || target?.protocol === "https:" ? target.toString() : link;
	} catch {
		return link;
	}
}

/** Replaces Google's grounding links by the pages they lead to; a page two links lead to is one source. */
async function resolveRedirects(result: SearchResponse, signal: AbortSignal | undefined): Promise<SearchResponse> {
	const links = new Set([...result.sources, ...(result.citations ?? [])].map(entry => entry.url).filter(isGroundingRedirect));
	if (links.size === 0) return result;
	const targets = new Map(await Promise.all([...links].map(async link => [link, await redirectTarget(link, signal)] as const)));
	signal?.throwIfAborted();
	const resolved = <T extends { url: string }>(entry: T): T => ({ ...entry, url: targets.get(entry.url) ?? entry.url });
	const sources = new Map<string, SearchResponse["sources"][number]>();
	for (const source of result.sources.map(resolved)) if (!sources.has(source.url)) sources.set(source.url, source);
	return { ...result, sources: [...sources.values()], citations: result.citations?.map(resolved) };
}

/** The `webSearch` provider hook. */
export async function searchAntigravity(params: SearchParams): Promise<SearchResponse> {
	const { model, signal } = params;
	const result = await hostRoot.withAuth(
		params.modelRegistry.resolver(model, params.sessionId),
		async rawKey => {
			providerCooldowns.assertReady(PROVIDER_ID);
			const { accessToken, projectId } = parseAntigravityCredentials(rawKey);
			await ensureAntigravityVersion(signal);
			const endpoint = model.baseUrl.replace(/\/+$/, "") || ANTIGRAVITY_DAILY_ENDPOINT;
			const body = buildSearchRequest(params, process.env.ANTIGRAVITY_PROJECT_ID || projectId);
			const response = await fetchWithRetry(() => `${endpoint}/v1internal:streamGenerateContent?alt=sse`, {
				method: "POST",
				headers: { ...(await params.modelRegistry.resolveModelHeaders(model, signal)), ...antigravityHeaders(accessToken) },
				body: JSON.stringify(body),
				signal: withHardTimeout(signal, params.timeoutMs),
				fetch: googleFetch,
				maxAttempts: MAX_ATTEMPTS,
				defaultDelayMs: attempt => BASE_DELAY_MS * 2 ** attempt,
				maxDelayMs: RATE_LIMIT_BUDGET_MS,
				shouldRetryResponse: (refused, text) => !isUnattributedAntigravity429(PROVIDER_ID, refused.status, refused.headers, text),
			});
			if (!response.ok) throw searchFailure(response, (await response.text()).replaceAll(accessToken, "[redacted]"));
			if (!response.body) throw new SearchProviderError(BACKEND, "Gemini API returned no response body", 500);
			return readGroundedAnswer(response.body, body.model as string);
		},
		{ signal },
	);
	if (!result.answer && result.sources.length === 0) {
		throw new SearchProviderError(BACKEND, "Gemini API returned an empty grounded response", 502);
	}
	const resolved = await resolveRedirects(result, signal);
	const limit = params.numSearchResults ?? params.limit;
	return limit ? { ...resolved, sources: resolved.sources.slice(0, limit) } : resolved;
}
