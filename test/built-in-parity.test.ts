/**
 * The same made-up inputs through this extension and through the google-antigravity provider omp once had built in,
 * on an omp that still ships it. Every other omp skips this file.
 */
import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { parseSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search/query";
import { googleHelperEnv, setGoogleFetchForTesting } from "../src/google-http";
import { STATIC_ROWS, toModelConfig } from "../src/models/catalog";
import { antigravityRanking, resetHostRankingForTest } from "../src/ranking";
import { TRANSCRIPTION_ROWS, transcribeAntigravity } from "../src/transcribe";
import { searchAntigravity } from "../src/web-search";
import { antigravityModel, apiKey, BARE_429_BODY, clearCooldown, hostModel, sseResponse, useTempStateDir } from "./helpers";

const load = (specifier: string): Promise<any> => import(specifier).catch(() => undefined);
const usage = await load("@oh-my-pi/pi-ai/usage/google-antigravity");
const transcription = await load("@oh-my-pi/pi-ai/transcription/google-gemini-cli-transcribe");
const gemini = await load("@oh-my-pi/pi-coding-agent/web/search/providers/gemini");
const catalog = await load("@oh-my-pi/pi-catalog/models");
const wire = await load("@oh-my-pi/pi-catalog/wire/antigravity-http");

let stateDir = "";
beforeAll(() => {
	stateDir = useTempStateDir();
});
afterEach(() => {
	setGoogleFetchForTesting(undefined);
	resetHostRankingForTest();
	clearCooldown(stateDir);
});

/** Runs `run` against `respond`; the result (or its error) and the JSON bodies it sent. */
async function observe(respond: () => Response, run: (fetch: any) => Promise<unknown>) {
	const bodies: any[] = [];
	const fetch = async (_input: unknown, init?: RequestInit) => {
		if (init?.method === "HEAD") return new Response(null, { status: 302, headers: { location: "https://page.example/" } });
		bodies.push(JSON.parse(String(init?.body)));
		return respond();
	};
	const result = await run(fetch).then(
		value => ({ value }),
		(error: { name: string; status?: number }) => ({ status: error.status }),
	);
	return { bodies, result };
}

describe.skipIf(!usage)("account choice", () => {
	const limit = (counter: string, window: string, left: number): UsageLimit =>
		({
			id: `google-antigravity:${counter}:default:${window}`,
			label: counter,
			scope: { provider: "google-antigravity", windowId: window },
			amount: { unit: "percent", remainingFraction: left, usedFraction: 1 - left },
			status: left <= 0 ? "exhausted" : "ok",
		}) as UsageLimit;
	const report = (limits: UsageLimit[], metadata: object = {}): UsageReport =>
		({ provider: "google-antigravity", fetchedAt: 1, limits, metadata }) as UsageReport;
	const summary = { quotaSource: "quota-summary" };
	const reports = [
		report([]),
		report([limit("google", "weekly", 0), limit("anthropic", "5h", 0.2), limit("openai", "weekly", 0.4), limit("google", "5h", 0.9)], summary),
		report([limit("google-argon", "weekly", 0), limit("google", "weekly", 0.5)], summary),
		report([limit("google", "daily", 0), limit("anthropic", "daily", 0.7)]),
		report([limit("default", "daily", 0.1)]),
	];
	const models = [undefined, "unknown-model", "chat_20706", "gemma-3", "openai/gpt-oss-120b", "gemini-4-argon-high", "claude-opus-6", ...STATIC_ROWS.map(row => row.id)];

	it("ranks, scopes, blocks and heals every model as the built-in strategy does", () => {
		const builtIn = usage.antigravityRankingStrategy;
		for (const modelId of models) {
			expect([modelId, antigravityRanking.blockScope({ modelId })]).toEqual([modelId, builtIn.blockScope({ modelId })]);
			for (const each of reports) {
				expect(antigravityRanking.findWindowLimits(each, { modelId })).toEqual(builtIn.findWindowLimits(each, { modelId }));
				expect(antigravityRanking.scopeLimits(each, { modelId })).toEqual(builtIn.scopeLimits(each, { modelId }));
			}
		}
		for (const each of reports) expect(antigravityRanking.healableBlockScopes(each)).toEqual(builtIn.healableBlockScopes(each));
		expect(antigravityRanking.windowDefaults).toEqual(builtIn.windowDefaults);
		expect(Object.keys(antigravityRanking).sort()).toEqual(Object.keys(builtIn).sort());
	});
});

describe.skipIf(!transcription)("speech to text", () => {
	const audio = new Uint8Array([1, 2, 3, 250]);
	const reply = (text: string) => () =>
		sseResponse([
			{
				response: {
					candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
					usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 15, totalTokenCount: 165 },
				},
			},
		]);
	const cases: [string, object, () => Response][] = [
		["plain", {}, reply("Hello.")],
		["language and vocabulary", { language: "nl", prompt: "Kubernetes", temperature: 0.3 }, reply("\u201cHallo.\u201d")],
		["fenced", { mimeType: "audio/mp3" }, reply("```text\n'Hi.'\n```")],
		["quoted speech", {}, reply('"Yes" and "no".')],
		["silence", {}, reply(" ")],
		["long audio", { audio: new Uint8Array(20 << 20).fill(9) }, reply("Long.")],
		["a blob", { audio: new Blob([audio]) }, reply("Blob.")],
		["not audio", { mimeType: "image/png" }, reply("x")],
		["timestamps", { timestampGranularities: ["word"] }, reply("x")],
		["not found", {}, () => Response.json({ error: { code: 404, message: "no" } }, { status: 404 })],
		["bad request", {}, () => Response.json({ error: { code: 400, message: "no" } }, { status: 400 })],
	];

	it("offers the built-in's models", () => {
		for (const row of TRANSCRIPTION_ROWS) {
			const builtIn = catalog.getBundledModel("google-antigravity", row.id);
			expect(builtIn).toMatchObject({ name: row.name, kind: row.kind, cost: row.cost });
		}
	});

	for (const row of TRANSCRIPTION_ROWS) {
		it.each(cases)(`${row.id}: %s`, async (_name, request, respond) => {
			const input = { audio, mimeType: "audio/wav", responseFormat: "json" as const, ...request };
			const builtIn = await observe(respond, fetch =>
				transcription.transcribeGeminiCli(catalog.getBundledModel("google-antigravity", row.id), input, { apiKey: apiKey(), fetch }),
			);
			const own = await observe(respond, fetch => {
				setGoogleFetchForTesting(fetch);
				return transcribeAntigravity(hostModel(row), input, { apiKey: apiKey() });
			});
			expect(own.result).toEqual(builtIn.result as never);
			expect(own.bodies.length).toBe(builtIn.bodies.length);
			own.bodies.forEach((body, index) => {
				const other = builtIn.bodies[index];
				// As in chat, the output cap agy sends for the model comes on top.
				const { maxOutputTokens: _cap, ...generationConfig } = body.request.generationConfig;
				expect([body.model, body.project, generationConfig]).toEqual([other.model, other.project, other.request.generationConfig]);
				expect(Bun.deepEquals(body.request.contents, other.request.contents)).toBe(true);
			});
		});
	}
});

describe.skipIf(!gemini || !wire)("web search", () => {
	const grounded = () =>
		sseResponse([
			{ response: { candidates: [{ content: { role: "model", parts: [{ text: "Bun " }] } }] } },
			{
				response: {
					candidates: [
						{
							content: { role: "model", parts: [{ text: "1.5" }] },
							groundingMetadata: {
								groundingChunks: [
									{ web: { uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/a", title: "A" } },
									{ web: { uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/b", title: "B" } },
									{ web: { uri: "https://bun.sh/" } },
									{},
								],
								groundingSupports: [{ segment: { text: "1.5" }, groundingChunkIndices: [0, 2, 3] }],
								webSearchQueries: ["bun", "bun"],
							},
						},
					],
					usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 9 },
					modelVersion: "served",
				},
			},
		]);
	const cases: [string, object, () => Response][] = [
		["plain", {}, grounded],
		["operators", { query: "bun domain:bun.sh since:2026-01-01" }, grounded],
		["limits and sampling", { numSearchResults: 1, maxOutputTokens: 500, temperature: 0.2 }, grounded],
		["tools", { googleSearch: { x: 1 }, codeExecution: {}, urlContext: {} }, grounded],
		["thinking level", { thinkingLevel: "high" }, grounded],
		["empty", {}, () => sseResponse([{ response: { candidates: [] } }])],
		["unauthorized", {}, () => new Response("no", { status: 401 })],
		["bad request", {}, () => new Response("no", { status: 400 })],
	];

	for (const id of ["gemini-2.5-flash", "gemini-3.8-flash", "gemini-3.1-pro", "claude-sonnet-5-5"]) {
		it.each(cases)(`${id}: %s`, async (_name, extra, respond) => {
			const access = { accessToken: "access-0", projectId: "project-0" };
			const params = (model: unknown) => {
				const query = (extra as { query?: string }).query ?? "bun release";
				return {
					query,
					parsedQuery: parseSearchQuery(query),
					systemPrompt: "Answer from the web.",
					authStorage: { oauth: { access: async () => access } },
					modelRegistry: { resolver: () => apiKey(), resolveModelHeaders: async () => undefined },
					model,
					...extra,
				} as any;
			};
			const builtIn = await observe(respond, fetch => new gemini.GeminiProvider().search({ ...params(catalog.getBundledModel("google-antigravity", id)), fetch }));
			const own = await observe(respond, fetch => {
				setGoogleFetchForTesting(fetch);
				return searchAntigravity(params(antigravityModel(id)));
			});
			expect(own.result).toEqual(builtIn.result as never);
			const strip = ({ requestId: _id, ...body }: { requestId: string }) => body;
			expect(own.bodies.map(strip)).toEqual(builtIn.bodies.map(strip).slice(0, own.bodies.length));
		});
	}

	it("sends a refusal that names no quota once, as the built-in does", async () => {
		const refuse = () => new Response(BARE_429_BODY, { status: 429 });
		const own = await observe(refuse, fetch => {
			setGoogleFetchForTesting(fetch);
			return searchAntigravity({
				query: "bun",
				modelRegistry: { resolver: () => apiKey(), resolveModelHeaders: async () => undefined },
				model: antigravityModel("gemini-2.5-flash"),
			} as any);
		});
		expect(own.bodies).toHaveLength(1);
	});
});

it.skipIf(!wire)("sends requests through the proxy omp's PI_PROXY variables name", () => {
	const inherited = { PATH: "/bin", https_proxy: "http://old:1", NO_PROXY: "internal" };
	for (const env of [inherited, { ...inherited, PI_PROXY: "http://all:2" }, { ...inherited, PI_PROXY: "http://all:2", PI_PROXY_GOOGLE_ANTIGRAVITY: "http://own:3" }]) {
		expect(JSON.parse(JSON.stringify(googleHelperEnv(env)))).toEqual(wire.antigravityHelperEnv(env));
	}
});

const vision = await load("@oh-my-pi/pi-ai/providers/vision-guard");
it.skipIf(!vision?.acceptsVideoPart || !usage)("takes video questions on the models the built-in took them on", () => {
	const wireModel = (id: string) => ({ ...antigravityModel(id), wireApi: toModelConfig(STATIC_ROWS.find(row => row.id === id)!).wireApi });
	for (const id of ["gemini-3.8-flash", "gemini-3.1-pro", "claude-sonnet-5-5", "gpt-oss-120b"]) {
		expect([id, vision.acceptsVideoPart(wireModel(id))]).toEqual([id, vision.acceptsVideoPart(catalog.getBundledModel("google-antigravity", id))]);
	}
});
