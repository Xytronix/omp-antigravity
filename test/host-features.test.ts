/**
 * Account choice, idle logins, speech to text and web search through omp's own registry, credential store, auth
 * broker and search tool. Google is a recording stub. A feature an omp lacks the hook for is checked to stay off.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { AuthBrokerRefresher } from "@oh-my-pi/pi-ai/auth-broker";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as hostOAuth from "@oh-my-pi/pi-ai/oauth";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import * as transcription from "@oh-my-pi/pi-ai/transcription";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { roleCandidatePool } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { VERSION } from "@oh-my-pi/pi-utils";
import { PROVIDER_ID } from "../src/constants";
import { setGoogleFetchForTesting } from "../src/google-http";
import { registerAntigravityProvider, resetMissingFeaturesForTest } from "../src/provider";
import { resetHostRankingForTest } from "../src/ranking";
import { hostTranscribes } from "../src/transcribe";
import { streamSimpleAntigravity } from "../src/transport/stream-simple";
import { apiKey, BARE_429_BODY, clearCooldown, QUOTA_RESET_BODY, sseResponse, useTempStateDir, withEnv } from "./helpers";

// omp 19.8.2 run from source on Bun 1.5 cannot load its search tool (see `src/host-root.ts`).
const searchTool = await import("@oh-my-pi/pi-coding-agent/web/search/index").catch(() => undefined);

const brokerCli: any = await import("@oh-my-pi/pi-coding-agent/cli/auth-broker-cli").catch(() => undefined);

const contextImages: any = await import("@oh-my-pi/pi-coding-agent/blob-broker/context-images");
const { declaredRemoteImageUrls }: any = await import("@oh-my-pi/pi-catalog/compat/remote-image-urls");

const SOURCE = "host-features-test";
const HOUR_MS = 3_600_000;
const ON_USE_ONLY = "refreshesOnUseOnly" in hostOAuth;
const AUDIO = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]);

interface Call {
	origin: string;
	path: string;
	account: string;
	body: any;
	method: string;
}

let stateDir = "";
let tempDir = "";
let storage: AuthStorage;
let registry: ModelRegistry;
let calls: Call[] = [];
let logged: string[] = [];
/** Used share of each account's counters, answered to quota checks: `{ a: { gemini: 0.9, "3p": 0.1 } }`. */
let used: Record<string, Record<string, number>> = {};
let answer: (call: Call) => Response;
const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();

const text = (value: string, extra: object = {}) =>
	sseResponse([{ response: { candidates: [{ content: { role: "model", parts: [{ text: value }] }, finishReason: "STOP", ...extra }] } }]);
const sent = (part: string) => calls.filter(call => call.path.includes(part));

async function google(input: string | URL | Request, init?: RequestInit): Promise<Response> {
	const url = new URL(input instanceof Request ? input.url : String(input));
	const raw = typeof init?.body === "string" ? init.body : "";
	const account = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer (fresh-|access-)?/, "");
	const call = { origin: url.origin, path: url.pathname, account, body: raw.startsWith("{") ? JSON.parse(raw) : raw, method: init?.method ?? "GET" };
	calls.push(call);
	init?.signal?.throwIfAborted();
	if (url.pathname === "/token") {
		const refresh = new URLSearchParams(raw).get("refresh_token")!;
		return Response.json({ access_token: `fresh-${refresh.replace("refresh-", "")}`, expires_in: 3599, token_type: "Bearer" });
	}
	if (url.pathname.endsWith(":retrieveUserQuotaSummary")) {
		const resetTime = new Date(Date.now() + 12 * HOUR_MS).toISOString();
		const buckets = Object.entries(used[account] ?? {}).map(([group, share]) => ({
			bucketId: `${group}-weekly`,
			window: "weekly",
			remainingFraction: 1 - share,
			resetTime,
		}));
		return Response.json({ groups: [{ buckets }] });
	}
	if (init?.method === "HEAD") return new Response(null, { status: 302, headers: { location: `https://bun.sh/${url.pathname.at(-1)}` } });
	return answer(call);
}

const login = (name: string, expires = Date.now() + HOUR_MS) => ({
	type: "oauth" as const,
	access: `access-${name}`,
	refresh: `refresh-${name}`,
	expires,
	projectId: `project-${name}`,
	accountId: name,
	email: `${name}@example.test`,
});

function register(): void {
	registerAntigravityProvider({
		logger: { warn() {}, info: (message: string) => logged.push(message) },
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		registerProvider: (name: string, config: Parameters<ExtensionAPI["registerProvider"]>[1]) => registry.registerProvider(name, config, SOURCE),
	} as unknown as ExtensionAPI);
}

beforeAll(async () => {
	stateDir = useTempStateDir();
	await Settings.init({ inMemory: true });
});
afterAll(() => resetSettingsForTest());
beforeEach(async () => {
	calls = [];
	used = {};
	answer = () => text("ok");
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-antigravity-features-"));
	storage = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(tempDir, "auth.db")));
	registry = new ModelRegistry(storage, path.join(tempDir, "models.yml"), { cacheDbPath: path.join(tempDir, "models.db") });
	setGoogleFetchForTesting(google as typeof fetch);
	resetHostRankingForTest();
	register();
});
afterEach(() => {
	setSystemTime();
	handlers.get("session_shutdown")?.({}, undefined);
	registry.unregisterProvider(PROVIDER_ID);
	unregisterCustomApis(SOURCE);
	storage.close();
	setGoogleFetchForTesting(undefined);
	resetHostRankingForTest();
	clearCooldown(stateDir);
	fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("account choice", () => {
	const ranks = () => "rankingFor" in storage.usage;
	const pick = async (session: string, modelId: string) => JSON.parse((await storage.keys.get(PROVIDER_ID, session, { modelId }))!).token;

	it("serves each model family from the account with that family's allowance left", async () => {
		if (!ranks()) return;
		await storage.credentials.set(PROVIDER_ID, [login("a"), login("b")]);
		used = { a: { gemini: 1, "3p": 0.1 }, b: { gemini: 0.2, "3p": 1 } };
		for (let i = 0; i < 6; i++) {
			expect(await pick(`gemini-${i}`, "gemini-3.1-pro")).toBe("access-b");
			expect(await pick(`claude-${i}`, "claude-sonnet-5-5")).toBe("access-a");
			expect(await pick(`gpt-${i}`, "gpt-oss-120b")).toBe("access-a");
		}
	});

	it("blocks a refused family on the account, not its other families, and lifts the block once quota is back", async () => {
		if (!ranks()) return;
		await storage.credentials.set(PROVIDER_ID, [login("a"), login("b")]);
		used = { a: { gemini: 0.1, "3p": 0.1 }, b: { gemini: 0.6, "3p": 0.6 } };
		expect(await pick("one", "gemini-3.1-pro")).toBe("access-a");
		await storage.limits.markReached(PROVIDER_ID, "one", { modelId: "gemini-3.1-pro", retryAfterMs: 5 * HOUR_MS, providerTimed: true });
		expect(await pick("two", "gemini-3.8-flash")).toBe("access-b");
		expect(await pick("three", "claude-sonnet-5-5")).toBe("access-a");
		// omp trusts a report over a block only once the block is some minutes old.
		setSystemTime(new Date(Date.now() + 10 * 60_000));
		await storage.usage.reports({ provider: PROVIDER_ID });
		expect(await pick("four", "gemini-3.8-flash")).toBe("access-a");
	});
});

describe("idle logins", () => {
	const sweep = () => new AuthBrokerRefresher({ storage }).tick();
	// An omp with the provider still built in has the same rule of its own; this turns that one off.
	const withoutBuiltInRule = (run: () => Promise<void>, own?: string) => withEnv({ PI_AI_ANTIGRAVITY_REFRESH: "always", OMP_ANTIGRAVITY_REFRESH: own }, run);

	it("are left alone by the broker sweep and renewed by the request that uses them", () => withoutBuiltInRule(async () => {
		await storage.credentials.set(PROVIDER_ID, [login("idle", Date.now() + 3 * 60_000)]);
		await sweep();
		expect(sent("/token")).toHaveLength(0);
		// In the last minute only an omp with `refreshOnUseOnly` can tell the sweep from a request.
		await storage.credentials.set(PROVIDER_ID, [login("idle", Date.now() + 30_000)]);
		await sweep();
		expect(sent("/token")).toHaveLength(ON_USE_ONLY ? 0 : 1);
		calls = [];
		await storage.credentials.set(PROVIDER_ID, [login("idle", Date.now() - HOUR_MS)]);
		if (ON_USE_ONLY) await sweep();
		expect(sent("/token")).toHaveLength(0);
		const key = JSON.parse((await storage.keys.get(PROVIDER_ID, "session", { modelId: "gemini-3.1-pro" }))!);
		expect(key.token).toBe("fresh-idle");
		expect(sent("/token")).toHaveLength(1);
	}));

	it("are renewed by the sweep with OMP_ANTIGRAVITY_REFRESH=always", async () => {
		await withoutBuiltInRule(async () => {
			register();
			await storage.credentials.set(PROVIDER_ID, [login("idle", Date.now() + 3 * 60_000)]);
			await sweep();
			expect(sent("/token")).toHaveLength(1);
		}, "always");
	});

	it.skipIf(!brokerCli?.loadBrokerExtensionProviders || !!getProviderDefinition(PROVIDER_ID))("are left alone by a broker that loaded the installed extension", async () => {
		// The broker loads its own copy of the extension; without a helper that copy cannot send anything.
		await withEnv({ OMP_ANTIGRAVITY_HELPER: "/nonexistent" }, async () => {
			registry.unregisterProvider(PROVIDER_ID);
			await storage.credentials.set(PROVIDER_ID, [login("idle", Date.now() + 3 * 60_000)]);
			await brokerCli.loadBrokerExtensionProviders(Settings.isolated(), { extensions: [path.join(import.meta.dir, "../src/index.ts")], noExtensions: true }, storage);
			expect(hostOAuth.getOAuthProviders().some(provider => provider.id === PROVIDER_ID)).toBe(true);
			await sweep();
			expect(storage.credentials.list(PROVIDER_ID)[0]!.credential).toMatchObject({ access: "access-idle" });
			if (ON_USE_ONLY) expect((hostOAuth as any).refreshesOnUseOnly(PROVIDER_ID)).toBe(true);
			expect(sent("/token")).toHaveLength(0);
		});
	});
});

describe("speech to text", () => {
	const row = (id: string) => registry.getAll("all").find(model => model.provider === PROVIDER_ID && model.id === id);
	const dictate = (id: string, request: object = {}, signal?: AbortSignal) => {
		const model = row(id)!;
		return (transcription.transcribeAudio as any)(
			model,
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json", ...request },
			{ apiKey: registry.resolver(model, "session"), signal },
			(registry as any).getProviderTranscribe(PROVIDER_ID),
		);
	};

	it("lists its models only on an omp that hands it the audio", () => {
		for (const id of ["gemini-3-flash-transcribe", "gemini-2.5-flash-transcribe"]) {
			if (!hostTranscribes()) expect(row(id)).toBeUndefined();
			else {
				expect(row(id)?.kind).toBe("stt");
				expect(transcription.isTranscriptionApi(row(id)!.api)).toBe(true);
			}
		}
	});

	it("keeps its models for dictation after the account's roster was fetched", async () => {
		if (!hostTranscribes()) return;
		await storage.credentials.set(PROVIDER_ID, [login("a")]);
		await registry.refreshProvider(PROVIDER_ID, "online");
		const pool = roleCandidatePool("dictation", Settings.isolated(), registry).map(model => `${model.provider}/${model.id}`);
		expect(pool).toContain("google-antigravity/gemini-3-flash-transcribe");
		expect(pool).toContain("google-antigravity/gemini-2.5-flash-transcribe");
	});

	it("sends the audio to the chat model with the language and vocabulary hints", async () => {
		if (!hostTranscribes()) return;
		await storage.credentials.set(PROVIDER_ID, [login("a")]);
		answer = () => text("\u201cHallo Welt.\u201d");
		const result = await dictate("gemini-3-flash-transcribe", { language: "de", prompt: "Kubernetes" });
		expect(result.text).toBe("Hallo Welt.");
		const [call] = sent(":streamGenerateContent");
		expect(call!.body.model).toBe("gemini-3-flash");
		expect(call!.body.project).toBe("project-a");
		const { parts } = call!.body.request.contents[0];
		expect(parts[0]).toEqual({ inlineData: { mimeType: "audio/wav", data: "UklGRgECAwQ=" } });
		expect(parts.at(-1).text).toContain("most likely de");
		expect(parts.at(-1).text).toContain("Kubernetes");
		expect(call!.body.request.generationConfig).toEqual({ temperature: 0 });
	});

	it("sends nothing through omp's OpenAI transport, which omp's media tool runs without the handler", async () => {
		if (!hostTranscribes()) return;
		const direct = transcription.transcribeAudio(
			row("gemini-3-flash-transcribe")!,
			{ audio: AUDIO, mimeType: "audio/wav", responseFormat: "json" },
			{
				apiKey: apiKey(),
				fetch: async (input, init) => {
					// Only the refused scheme reaches the real `fetch`, so a regression cannot leave the machine.
					if (/^https?:/.test(String(input))) throw new Error(`would have sent the audio to ${input}`);
					return fetch(input, init);
				},
			},
		);
		await expect(direct).rejects.toThrow("protocol must be");
		expect(calls).toEqual([]);
	});

	it("uses the account with allowance left and asks only Google's host", async () => {
		if (!hostTranscribes() || !("rankingFor" in storage.usage)) return;
		await storage.credentials.set(PROVIDER_ID, [login("a"), login("b")]);
		used = { a: { gemini: 1 }, b: { gemini: 0.2 } };
		await dictate("gemini-3-flash-transcribe");
		expect(sent(":retrieveUserQuotaSummary").length).toBeGreaterThan(0);
		expect([...new Set(calls.map(call => call.origin))]).toEqual(["https://daily-cloudcode-pa.googleapis.com"]);
		expect(sent(":streamGenerateContent").map(call => call.account)).toEqual(["b"]);
	});

	it("sends ten minutes of audio in one request", async () => {
		if (!hostTranscribes()) return;
		await storage.credentials.set(PROVIDER_ID, [login("a")]);
		const audio = new Uint8Array(10 * 60 * 32_000).fill(7);
		await dictate("gemini-2.5-flash-transcribe", { audio: new Blob([audio]) });
		const [call, ...rest] = sent(":streamGenerateContent");
		expect(rest).toEqual([]);
		expect(Buffer.from(call!.body.request.contents[0].parts[0].inlineData.data, "base64").equals(audio)).toBe(true);
	});

	it("stops when cancelled, with the caller's reason", async () => {
		if (!hostTranscribes()) return;
		await storage.credentials.set(PROVIDER_ID, [login("a")]);
		const abort = new AbortController();
		answer = () =>
			new Response(new ReadableStream({ start: () => queueMicrotask(() => abort.abort(new Error("dictation stopped"))) }), {
				headers: { "content-type": "text/event-stream" },
			});
		await expect(dictate("gemini-3-flash-transcribe", {}, abort.signal)).rejects.toThrow("dictation stopped");
	});

	it("reports an HTTP failure with its status and never retries a refusal that names no quota", async () => {
		if (!hostTranscribes()) return;
		await storage.credentials.set(PROVIDER_ID, [login("a"), login("b")]);
		answer = () => Response.json({ error: { code: 404, message: "not found" } }, { status: 404 });
		const failure = await dictate("gemini-3-flash-transcribe").catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(transcription.TranscriptionApiError);
		expect(failure.status).toBe(404);
		calls = [];
		answer = () => new Response(BARE_429_BODY, { status: 429 });
		await expect(dictate("gemini-3-flash-transcribe")).rejects.toThrow("without naming a quota");
		expect(sent(":streamGenerateContent")).toHaveLength(1);
	});
});

it("gives omp its web search", async () => {
	await storage.credentials.set(PROVIDER_ID, [login("a")]);
	answer = () => text("Bun 1.5 is out.");
	const model = registry.getAll().find(each => each.provider === PROVIDER_ID && each.id === "gemini-3.8-flash")!;
	const result = await registry.getProviderWebSearch(PROVIDER_ID)!({ query: "bun", model, authStorage: storage, modelRegistry: registry } as never);
	expect(result.answer).toBe("Bun 1.5 is out.");
	expect(model.webSearch).toBe("gemini");
});

describe.skipIf(!searchTool)("web search", () => {
	const redirect = (name: string) => `https://vertexaisearch.cloud.google.com/grounding-api-redirect/${name}`;
	const grounded = () =>
		text("Bun 1.5 is out.", {
			groundingMetadata: {
				groundingChunks: [{ web: { uri: redirect("x"), title: "Bun" } }, { web: { uri: redirect("y"), title: "Blog" } }],
				groundingSupports: [{ segment: { text: "Bun 1.5" }, groundingChunkIndices: [0] }],
				webSearchQueries: ["bun release"],
			},
		});
	const search = (query: string, model = `${PROVIDER_ID}/gemini-3.8-flash`) =>
		searchTool!.runSearchQuery({ query, model }, { authStorage: storage, modelRegistry: registry, settings: Settings.isolated(), sessionId: "session" });

	// Earlier hosts check Gemini's built-in API before consulting the extension.
	if (Bun.semver.order(VERSION, "19.8.12") < 0) {
		it("reports search as unavailable before omp can route to the extension", async () => {
			await storage.credentials.set(PROVIDER_ID, [login("a")]);
			expect((await search("bun")).details.error).toContain("Gemini web search is unavailable");
			expect(sent(":streamGenerateContent")).toHaveLength(0);
		});
		return;
	}

	it("answers omp's search tool with pages in place of Google's redirect links", async () => {
		await storage.credentials.set(PROVIDER_ID, [login("a")]);
		answer = grounded;
		const { response } = (await search("bun release domain:bun.sh")).details;
		expect(response.answer).toBe("Bun 1.5 is out.");
		expect(response.sources.map(source => source.url)).toEqual(["https://bun.sh/x", "https://bun.sh/y"]);
		expect(response.citations).toEqual([{ url: "https://bun.sh/x", title: "Bun", citedText: "Bun 1.5" }]);
		const [call] = sent(":streamGenerateContent");
		expect(call!.body.model).toBe("gemini-3.8-flash-low");
		expect(call!.body.request.tools).toEqual([{ googleSearch: {} }]);
		expect(call!.body.request.contents[0].parts[0].text).toContain("site:bun.sh");
	});

	it("serves a session on any of its models", async () => {
		await storage.credentials.set(PROVIDER_ID, [login("a")]);
		answer = grounded;
		const sessionModel = registry.getAll().find(model => model.provider === PROVIDER_ID && model.id === "claude-sonnet-5-5")!;
		await searchTool!.runSearchQuery({ query: "bun", model: "web/hosted" }, { authStorage: storage, modelRegistry: registry, settings: Settings.isolated(), sessionModel });
		expect(sent(":streamGenerateContent")[0]!.body.model).toBe("gemini-2.5-flash");
	});

	it("moves a spent quota to the next account, and a refusal that names none to nobody", async () => {
		await storage.credentials.set(PROVIDER_ID, [login("a"), login("b")]);
		let first: string | undefined;
		answer = call => ((first ??= call.account) === call.account ? new Response(QUOTA_RESET_BODY, { status: 429, headers: { "retry-after": "7200" } }) : grounded());
		const { details } = await search("bun");
		expect(details.error).toBeUndefined();
		expect(details.response.sources).toHaveLength(2);
		expect(new Set(sent(":streamGenerateContent").map(call => call.account)).size).toBe(2);
		calls = [];
		answer = () => new Response(BARE_429_BODY, { status: 429 });
		await search("bun").catch(() => undefined);
		await search("bun again").catch(() => undefined);
		expect(sent(":streamGenerateContent")).toHaveLength(1);
	}, 20_000);
});

it("lists its default model and offers sessions on any of its models its own image and search models", () => {
	const models = registry.getAll().filter(model => model.provider === PROVIDER_ID);
	expect(models.length).toBeGreaterThan(0);
	expect(new Set(models.map(model => `${model.imageModel} ${model.webSearchModel}`))).toEqual(new Set(["gemini-3-pro-image gemini-2.5-flash"]));
	if (models.some(model => model.isProviderDefault)) expect(models.filter(model => model.isProviderDefault).map(model => model.id)).toEqual(["gemini-3.1-pro"]);
});

it("sends an image link omp passes on as a link, and tells an omp that asks that it may", async () => {
	const model = registry.getAll().find(each => each.provider === PROVIDER_ID && each.id === "gemini-3.1-pro")!;
	const url = "https://images.example/cat.png";
	const content = [{ type: "image", data: "", mimeType: "image/png", url }, { type: "text", text: "What is this?" }];
	await streamSimpleAntigravity(model, { messages: [{ role: "user", content, timestamp: 1 }] } as never, { apiKey: apiKey(), reasoning: "low" as never }).result();
	expect(JSON.stringify(sent(":streamGenerateContent")[0]!.body.request.contents)).toContain(JSON.stringify({ fileData: { fileUri: url, mimeType: "image/png" } }));
	if (declaredRemoteImageUrls) expect(contextImages.supportsRemoteImageUrls(model)).toBe(true);
});

it("names what this omp lacks once per process", () => {
	resetMissingFeaturesForTest();
	logged = [];
	handlers.get("session_start")?.({}, { hasUI: false, modelRegistry: registry });
	handlers.get("session_start")?.({}, { hasUI: false, modelRegistry: registry });
	const lines = logged.filter(line => line.includes("a newer omp is needed"));
	expect(lines).toHaveLength("rankingFor" in storage.usage && hostTranscribes() && ON_USE_ONLY ? 0 : 1);
});
