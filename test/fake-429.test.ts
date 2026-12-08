/**
 * The fingerprint refusal (a bare 429 with no quota attribution) must stay on
 * the account that received it: one HTTP request to one host, and an
 * error the stock host neither retries nor rotates. Real quota 429s keep the
 * host's normal rotation.
 */
import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, registerCustomApi, registerOAuthProvider, streamSimple, unregisterCustomApis } from "@oh-my-pi/pi-ai";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { PROVIDER_API, PROVIDER_ID } from "../src/constants";
import { providerCooldowns } from "../src/cooldown";
import { isUnattributedAntigravity429, UNATTRIBUTED_REJECTION_PREFIX } from "../src/errors";
import { antigravityApiKey, refreshAntigravityToken } from "../src/oauth";
import { streamSimpleAntigravity } from "../src/transport/stream-simple";
import {
	antigravityModel,
	apiKey,
	BARE_429_BODY,
	clearCooldown,
	context,
	errorInfoBody,
	QUOTA_FAILURE_BODY,
	QUOTA_RESET_BODY,
	recordingFetch,
	sseResponse,
	useTempStateDir,
} from "./helpers";

let stateDir = "";
beforeAll(() => {
	stateDir = useTempStateDir();
});
afterEach(() => {
	clearCooldown(stateDir);
	delete process.env.OMP_ANTIGRAVITY_COOLDOWN_MINUTES;
});

const rejection = (body: string, headers: Record<string, string> = {}) =>
	new Response(body, { status: 429, headers: { "content-type": "application/json", ...headers } });

/** Every verdict a stock host takes from an assistant error before retrying or rotating. */
function hostVerdicts(message: { errorMessage?: string; errorStatus?: number; errorId?: number }) {
	const text = message.errorMessage ?? "";
	const status = message.errorStatus ?? AIError.status({ message: text });
	const id = AIError.classifyMessage(message as never);
	return {
		retriable: AIError.retriable(id),
		usageLimitOutcome: AIError.isUsageLimitOutcome(status, text),
		authRetryable: AIError.isAuthRetryableError(message),
		accountPolicy: AIError.is(id, AIError.Flag.AccountPolicy),
		status,
	};
}

describe("isUnattributedAntigravity429", () => {
	it("matches only a google-antigravity 429 without retry timing, details, or quota text", () => {
		expect(isUnattributedAntigravity429(PROVIDER_ID, 429, new Headers(), BARE_429_BODY)).toBe(true);
		expect(isUnattributedAntigravity429(PROVIDER_ID, 429, undefined, "")).toBe(true);
		expect(isUnattributedAntigravity429(PROVIDER_ID, 429, undefined, errorInfoBody("SOMETHING_ELSE"))).toBe(true);
		expect(isUnattributedAntigravity429(PROVIDER_ID, 429, new Headers({ "retry-after": "30" }), BARE_429_BODY)).toBe(false);
		expect(isUnattributedAntigravity429(PROVIDER_ID, 429, undefined, QUOTA_RESET_BODY)).toBe(false);
		expect(isUnattributedAntigravity429(PROVIDER_ID, 429, undefined, QUOTA_FAILURE_BODY)).toBe(false);
		expect(isUnattributedAntigravity429(PROVIDER_ID, 429, undefined, errorInfoBody("QUOTA_EXHAUSTED"))).toBe(false);
		expect(isUnattributedAntigravity429(PROVIDER_ID, 503, undefined, BARE_429_BODY)).toBe(false);
		expect(isUnattributedAntigravity429("google", 429, undefined, BARE_429_BODY)).toBe(false);
	});
});

describe("transport", () => {
	it("sends a bare 429 once, to one host, as an error the host neither retries nor rotates", async () => {
		const { fetch, calls } = recordingFetch(() => rejection(BARE_429_BODY));
		const result = await streamSimpleAntigravity(antigravityModel("gemini-3.1-pro"), context, {
			apiKey: apiKey(),
			fetch,
			maxRetryDelayMs: 1,
		}).result();
		expect(calls).toHaveLength(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(UNATTRIBUTED_REJECTION_PREFIX);
		expect(result.errorMessage).not.toContain("RESOURCE_EXHAUSTED");
		expect(hostVerdicts(result)).toEqual({
			retriable: false,
			usageLimitOutcome: false,
			authRetryable: false,
			accountPolicy: false,
			status: undefined,
		});
		expect(providerCooldowns.isCooling(PROVIDER_ID)).toBe(true);
	});

	it("fails fast with no request while the provider cools down", async () => {
		providerCooldowns.trip(PROVIDER_ID, "test refusal");
		const { fetch, calls } = recordingFetch(() => sseResponse([]));
		const result = await streamSimpleAntigravity(antigravityModel("gemini-3.1-pro"), context, { apiKey: apiKey(), fetch }).result();
		expect(calls).toHaveLength(0);
		expect(result.errorMessage).toContain("requests are paused on every account until");
		expect(hostVerdicts(result).retriable).toBe(false);
	});

	it("does not fail over a bare 429 returned by the empty-stream replay", async () => {
		const { fetch, calls } = recordingFetch(index => {
			if (index > 0) return rejection(BARE_429_BODY);
			// An empty 200 SSE stream: the transport replays it against `response.url`.
			const empty = new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
			Object.defineProperty(empty, "url", { value: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse" });
			return empty;
		});
		const result = await streamSimpleAntigravity(antigravityModel("gemini-3.1-pro"), context, {
			apiKey: apiKey(),
			fetch,
			maxRetryDelayMs: 1,
		}).result();
		expect(calls).toHaveLength(2);
		expect(new Set(calls.map(call => new URL(call.url).host)).size).toBe(1);
		expect(result.errorMessage).toContain(UNATTRIBUTED_REJECTION_PREFIX);
	});

	it("treats an in-stream SSE error chunk carrying a bare 429 the same way", async () => {
		const { fetch, calls } = recordingFetch(() => sseResponse([JSON.parse(BARE_429_BODY)]));
		const result = await streamSimpleAntigravity(antigravityModel("gemini-3.1-pro"), context, { apiKey: apiKey(), fetch }).result();
		expect(calls).toHaveLength(1);
		expect(result.errorMessage).toContain(UNATTRIBUTED_REJECTION_PREFIX);
		expect(providerCooldowns.isCooling(PROVIDER_ID)).toBe(true);
	});

	it("keeps a real quota 429 a status-bearing error the host can rotate", async () => {
		const { fetch, calls } = recordingFetch(() => rejection(QUOTA_FAILURE_BODY));
		const result = await streamSimpleAntigravity(antigravityModel("gemini-3.1-pro"), context, {
			apiKey: apiKey(),
			fetch,
			maxRetryDelayMs: 1,
		}).result();
		// Retried on the daily host only: there is no other host to fail over to.
		expect(calls.length).toBeGreaterThan(1);
		expect(new Set(calls.map(call => new URL(call.url).host))).toEqual(new Set(["daily-cloudcode-pa.googleapis.com"]));
		expect(result.errorStatus).toBe(429);
		expect(result.errorMessage).not.toContain(UNATTRIBUTED_REJECTION_PREFIX);
		// Blocks only this model on the account, not the whole account.
		expect(AIError.isModelScopedLimit(result)).toBe(true);
		expect(providerCooldowns.isCooling(PROVIDER_ID)).toBe(false);
	});
});

describe("through the host's credential rotation", () => {
	const ACCOUNTS = 4;
	let storage: AuthStorage | undefined;
	let tempDir = "";

	async function run(body: string): Promise<string[]> {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-antigravity-auth-"));
		const store = await SqliteAuthCredentialStore.open(path.join(tempDir, "auth.db"));
		storage = new AuthStorage(store, { usageProviderResolver: () => undefined });
		await storage.credentials.set(
			PROVIDER_ID,
			Array.from({ length: ACCOUNTS }, (_, index) => ({
				type: "oauth" as const,
				access: `access-${index}`,
				refresh: `refresh-${index}`,
				expires: Date.now() + 3_600_000,
				accountId: `account-${index}`,
				projectId: `project-${index}`,
				email: `account-${index}@example.test`,
			})),
		);
		const bearers: string[] = [];
		const { fetch } = recordingFetch(() => rejection(body));
		const counting = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				bearers.push(new Headers(init?.headers).get("authorization") ?? "");
				return fetch(input, init);
			},
			{ preconnect: fetch.preconnect },
		) as typeof globalThis.fetch;
		const model = antigravityModel("gemini-3.1-pro");
		await streamSimple(model, context, {
			apiKey: storage.keys.resolver(PROVIDER_ID, { sessionId: "s", modelId: model.id }),
			fetch: counting,
			maxRetryDelayMs: 1,
		}).result();
		return bearers;
	}

	beforeAll(() => {
		registerCustomApi(PROVIDER_API as never, streamSimpleAntigravity as never, "test", streamSimpleAntigravity as never);
		registerOAuthProvider({
			id: PROVIDER_ID,
			name: "test",
			login: async () => {
				throw new Error("no login in tests");
			},
			refreshToken: credentials => refreshAntigravityToken(credentials),
			getApiKey: antigravityApiKey,
			sourceId: "test",
		});
	});
	afterEach(() => {
		storage?.close();
		storage = undefined;
		if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("never moves a bare 429 to another account", async () => {
		const bearers = await run(BARE_429_BODY);
		expect(bearers).toHaveLength(1);
	});

	it("still rotates a 429 that names its quota", async () => {
		const bearers = await run(QUOTA_FAILURE_BODY);
		expect(new Set(bearers).size).toBeGreaterThan(1);
		unregisterCustomApis("test");
	});
});
