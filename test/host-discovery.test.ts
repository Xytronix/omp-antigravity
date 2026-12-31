/**
 * The host's catalog refresh runs the provider's model discovery with the
 * stored credential. omp 19.8.2 peeks the key without the provider's
 * `getApiKey`, so discovery gets the bare stored access token: one inside the
 * host's on-use refresh window arrives as stored, an expired one does not
 * arrive at all. In a session that does not use the provider neither sends a
 * request. With OMP_ANTIGRAVITY_REFRESH=always the stored login comes from the
 * session's credential store, and the requests go through the real helper
 * (scripts/build-helper.sh, or OMP_ANTIGRAVITY_HELPER) to a loopback server
 * that presents a test certificate for Google's hosts behind a loopback proxy.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { PROVIDER_ID } from "../src/constants";
import { ProviderCooldowns } from "../src/cooldown";
import { HelperProcess, setGoogleFetchForTesting } from "../src/google-http";
import { recordDiscovery, resetWireStateForTest } from "../src/models/wire-state";
import { registerAntigravityProvider } from "../src/provider";
import {
	clearCooldown,
	connectProxy,
	GOOGLEAPIS_TEST_TLS,
	helperBinary,
	helperEnv,
	rawHttpServer,
	recordGoogleRequests,
	useTempStateDir,
	withEnv,
} from "./helpers";

const SOURCE = "host-discovery-test";
const ALWAYS = { OMP_ANTIGRAVITY_REFRESH: "always" };
const DEFAULT = { OMP_ANTIGRAVITY_REFRESH: undefined };
const ROSTER = JSON.stringify({ models: { "gemini-3.1-flash-lite": { displayName: "Gemini 3.1 Flash Lite (account roster)" } } });
const TOKEN = JSON.stringify({ access_token: "refreshed-access", expires_in: 3599, token_type: "Bearer" });

function requestLine(request: string): string {
	return request.slice(0, request.indexOf("\r\n"));
}

/** No account's roster fetched yet on this machine: no recorded discovery, in memory or on disk. */
function forgetRosters(): void {
	resetWireStateForTest();
	fs.rmSync(path.join(process.env.OMP_ANTIGRAVITY_STATE_DIR!, "models.json"), { force: true });
}

describe("host catalog refresh", () => {
	let stateDir = "";
	let tempDir = "";
	let storage: AuthStorage | undefined;
	let registry: ModelRegistry | undefined;
	const cleanups: (() => unknown)[] = [];

	beforeAll(() => {
		stateDir = useTempStateDir();
		forgetRosters();
	});
	afterEach(() => {
		forgetRosters();
		registry?.unregisterProvider(PROVIDER_ID);
		registry = undefined;
		unregisterCustomApis(SOURCE);
		storage?.close();
		storage = undefined;
		for (const cleanup of cleanups.splice(0)) cleanup();
		vi.restoreAllMocks();
		setGoogleFetchForTesting(undefined);
		clearCooldown(stateDir);
		if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
	});

	/**
	 * One online catalog refresh, after a session started, with a single stored
	 * account whose token expires in `msLeft`. Every host fetch is recorded and
	 * never sent; so is every request to Google unless `google` sends it.
	 */
	async function refreshCatalog(msLeft: number, google?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-antigravity-discovery-"));
		const authDb = path.join(tempDir, "auth.db");
		storage = new AuthStorage(await SqliteAuthCredentialStore.open(authDb), {
			usageProviderResolver: () => undefined,
		});
		await storage.credentials.set(PROVIDER_ID, [
			{
				type: "oauth",
				access: "stored-access",
				refresh: "stored-refresh",
				expires: Date.now() + msLeft,
				projectId: "project-0",
				email: "account-0@example.test",
			},
		]);
		const { fetch, calls } = recordGoogleRequests(() => Response.json({ models: {} }));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetch);
		if (google) setGoogleFetchForTesting(google);
		const host = new ModelRegistry(storage, path.join(tempDir, "models.yml"), { cacheDbPath: path.join(tempDir, "models.db") });
		registry = host;
		const keys: (string | undefined)[] = [];
		const rosters: string[][] = [];
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		registerAntigravityProvider({
			logger: { warn() {}, info() {} },
			on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
				handlers.set(event, handler);
			},
			registerProvider: (name: string, config: Parameters<ExtensionAPI["registerProvider"]>[1]) =>
				host.registerProvider(
					name,
					{
						...config,
						fetchDynamicModels: async apiKey => {
							keys.push(apiKey);
							const rows = await config.fetchDynamicModels!(apiKey);
							rosters.push(rows.map(row => row.name));
							return rows;
						},
					},
					SOURCE,
				),
		} as unknown as ExtensionAPI);
		await handlers.get("session_start")?.({ type: "session_start" }, { hasUI: false, modelRegistry: host });
		cleanups.push(() => handlers.get("session_shutdown")?.({ type: "session_shutdown" }, undefined));
		await host.refresh("online");
		return {
			authDb,
			calls,
			keys,
			rosters,
			state: host.getProviderDiscoveryState(PROVIDER_ID),
			models: host.getAll().filter(model => model.provider === PROVIDER_ID),
		};
	}

	/** Google's token and Cloud Code Assist hosts on one loopback server, reached through the helper and a CONNECT proxy. */
	async function loopbackGoogle() {
		const server = rawHttpServer(
			request => {
				const body = request.startsWith("POST /token ") ? TOKEN : ROSTER;
				return `HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=UTF-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
			},
			{ tls: GOOGLEAPIS_TEST_TLS },
		);
		cleanups.push(server.stop);
		const proxy = await connectProxy(target =>
			target === "oauth2.googleapis.com:443" || target === "daily-cloudcode-pa.googleapis.com:443" ? server.port : undefined,
		);
		cleanups.push(proxy.stop);
		const helper = new HelperProcess(helperBinary(), helperEnv({ HTTPS_PROXY: `http://${proxy.address}` }));
		cleanups.push(() => helper.close());
		await helper.ready;
		return {
			server,
			proxy,
			fetch: (input: string | URL | Request, init?: RequestInit) => helper.request(String(input), init),
		};
	}

	async function storedAccess(authDb: string): Promise<string | undefined> {
		const reopened = new AuthStorage(await SqliteAuthCredentialStore.open(authDb), { usageProviderResolver: () => undefined });
		try {
			await reopened.credentials.reload();
			const credential = reopened.credentials.list(PROVIDER_ID)[0]?.credential;
			return credential?.type === "oauth" ? credential.access : undefined;
		} finally {
			reopened.close();
		}
	}

	it("hands discovery a token inside the on-use refresh window as stored, sends nothing and lists the bundled roster with the paid-plan rows before any roster was fetched", async () => {
		const { calls, keys, state, models } = await withEnv(DEFAULT, () => refreshCatalog(30_000));
		expect(keys).toEqual(["stored-access"]);
		expect(calls).toEqual([]);
		expect(state?.error).toBeUndefined();
		expect(models.map(model => model.id)).toEqual(expect.arrayContaining(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-3.1-pro"]));
	});

	it("skips discovery with an expired token instead of refreshing it", async () => {
		const { calls, keys } = await withEnv(DEFAULT, () => refreshCatalog(-60_000));
		expect(keys).toEqual([undefined]);
		expect(calls).toEqual([]);
	});

	it("with always, fetches the account roster through the helper with the stored login's project", async () => {
		const google = await loopbackGoogle();
		const { authDb, calls, keys, rosters, state } = await withEnv(ALWAYS, () => refreshCatalog(10 * 60_000, google.fetch));
		expect(keys).toEqual(["stored-access"]);
		expect(calls).toEqual([]);
		expect(google.proxy.requests.map(requestLine)).toEqual(["CONNECT daily-cloudcode-pa.googleapis.com:443 HTTP/1.1"]);
		expect(google.server.requests.map(requestLine)).toEqual(["POST /v1internal:fetchAvailableModels HTTP/1.1"]);
		const [head, body = ""] = google.server.requests[0]!.split("\r\n\r\n");
		expect(head).toContain("\r\nAuthorization: Bearer stored-access\r\n");
		expect(JSON.parse(body)).toMatchObject({ project: "project-0" });
		expect(state?.error).toBeUndefined();
		expect(rosters).toEqual([["Gemini 3.1 Flash Lite (account roster)"]]);
		expect(await storedAccess(authDb)).toBe("stored-access");
	});

	it("with always, refreshes an expired token once through the host, which stores it, then fetches with it", async () => {
		const google = await loopbackGoogle();
		const { authDb, calls, keys, rosters, state } = await withEnv(ALWAYS, () => refreshCatalog(-60_000, google.fetch));
		expect(keys).toEqual([undefined]);
		expect(calls).toEqual([]);
		expect(google.server.requests.map(requestLine)).toEqual([
			"POST /token HTTP/1.1",
			"POST /v1internal:fetchAvailableModels HTTP/1.1",
		]);
		expect(google.server.requests[0]).toContain("grant_type=refresh_token");
		expect(google.server.requests[0]).toContain("refresh_token=stored-refresh");
		expect(google.server.requests[1]).toContain("\r\nAuthorization: Bearer refreshed-access\r\n");
		expect(state?.error).toBeUndefined();
		expect(rosters).toEqual([["Gemini 3.1 Flash Lite (account roster)"]]);
		expect(await storedAccess(authDb)).toBe("refreshed-access");
	});

	it("with always, sends nothing, not even a token refresh, while the provider is paused", async () => {
		recordDiscovery("account-0@example.test", {}, {});
		new ProviderCooldowns().trip(PROVIDER_ID, "refusal");
		const { authDb, calls, keys, state } = await withEnv(ALWAYS, () => refreshCatalog(-60_000));
		expect(keys).toEqual([undefined]);
		expect(calls).toEqual([]);
		expect(state?.error).toContain("paused");
		expect(await storedAccess(authDb)).toBe("stored-access");
	});
});

/**
 * The account roster a session fetched (Neon included) outlives that session:
 * once nothing may fetch it (no session uses the provider, an expired token),
 * discovery leaves the host's last roster in place instead of replacing it
 * with the bundled one, and a subagent binding of the extension, which
 * re-registers the provider on the parent's catalog, does not cut the parent's
 * session out of discovery. Google is a recording stub throughout.
 */
describe("account roster across idle time and subagents", () => {
	const NEON = "gemini-4-neon";
	const NEON_ROSTER = {
		models: {
			"gemini-3.1-flash-lite": { displayName: "Gemini 3.1 Flash Lite" },
			"gemini-4-neon-high": { displayName: "Gemini Neon (High)", model: "MODEL_PLACEHOLDER_M532", thinkingLevel: 3, isInternal: true },
		},
	};
	let stateDir = "";
	let tempDir = "";
	let storage: AuthStorage | undefined;
	const registries: ModelRegistry[] = [];
	const shutdowns: (() => unknown)[] = [];

	beforeAll(() => {
		stateDir = useTempStateDir();
		forgetRosters();
	});
	afterEach(() => {
		forgetRosters();
		for (const shutdown of shutdowns.splice(0)) shutdown();
		for (const registry of registries.splice(0)) registry.unregisterProvider(PROVIDER_ID);
		unregisterCustomApis(SOURCE);
		storage?.close();
		storage = undefined;
		vi.restoreAllMocks();
		setGoogleFetchForTesting(undefined);
		clearCooldown(stateDir);
		if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
	});

	/** One stored account with a token valid `msLeft`, host fetches recorded and never sent, Google a roster stub. */
	async function setup(msLeft: number) {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-antigravity-roster-"));
		storage = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(tempDir, "auth.db")), {
			usageProviderResolver: () => undefined,
		});
		await storage.credentials.set(PROVIDER_ID, [
			{
				type: "oauth",
				access: "stored-access",
				refresh: "stored-refresh",
				expires: Date.now() + msLeft,
				projectId: "project-0",
				email: "account-0@example.test",
			},
		]);
		const host = recordGoogleRequests(() => Response.json({ models: {} }));
		vi.spyOn(globalThis, "fetch").mockImplementation(host.fetch);
		const google = recordGoogleRequests(() => Response.json(NEON_ROSTER));
		return { hostCalls: host.calls, googleCalls: google.calls };
	}

	/** A catalog on the shared model cache, as one omp process builds it. */
	function catalog(): ModelRegistry {
		const registry = new ModelRegistry(storage!, path.join(tempDir, "models.yml"), { cacheDbPath: path.join(tempDir, "models.db") });
		registries.push(registry);
		return registry;
	}

	/** One binding of the extension (a session or a subagent's), registering on `host`; returns its session hooks. */
	function bind(host: ModelRegistry) {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		let oauth: { login(callbacks: unknown): Promise<Record<string, unknown>> } | undefined;
		registerAntigravityProvider({
			logger: { warn() {}, info() {} },
			on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
			registerProvider: (name: string, config: Parameters<ExtensionAPI["registerProvider"]>[1]) => {
				oauth = config.oauth as typeof oauth;
				host.registerProvider(name, config, SOURCE);
			},
		} as unknown as ExtensionAPI);
		const ctx = (sessionId: string) => ({
			hasUI: false,
			modelRegistry: host,
			model: { provider: PROVIDER_ID, id: NEON },
			sessionManager: { getSessionId: () => sessionId },
		});
		return {
			oauth: oauth!,
			start: (sessionId: string) => {
				handlers.get("session_start")?.({ type: "session_start" }, ctx(sessionId));
				shutdowns.push(() => handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx(sessionId)));
			},
			shutdown: () => handlers.get("session_shutdown")?.({ type: "session_shutdown" }, undefined),
		};
	}

	const listed = (host: ModelRegistry, id = NEON) => host.find(PROVIDER_ID, id) !== undefined;

	it("lists the paid-plan models from the first start and drops them once a roster without them arrives", async () => {
		const { googleCalls } = await withEnv(DEFAULT, () => setup(30 * 60_000));
		const google = recordGoogleRequests(() => Response.json({ models: { "gemini-3.1-flash-lite": { displayName: "Gemini 3.1 Flash Lite" } } }));
		await withEnv(DEFAULT, async () => {
			const host = catalog();
			const session = bind(host);
			await host.refresh("online");
			for (const id of [NEON, "gemini-4-carbon", "gemini-4-hydrogen"]) expect(listed(host, id)).toBe(true);
			expect(googleCalls).toEqual([]);

			// The session fetches an account roster that has no paid-plan models.
			session.start("parent");
			await host.refresh("online");
			expect(google.calls.length).toBeGreaterThan(0);
			for (const id of [NEON, "gemini-4-carbon", "gemini-4-hydrogen"]) expect(listed(host, id)).toBe(false);
			expect(listed(host, "gemini-3.1-flash-lite")).toBe(true);
			expect(listed(host, "gemini-3.1-pro")).toBe(true);
		});
	});

	it("keeps the session's account roster once no session may fetch it, in this process and the next", async () => {
		const { hostCalls, googleCalls } = await withEnv(DEFAULT, () => setup(30 * 60_000));
		await withEnv(DEFAULT, async () => {
			const host = catalog();
			const session = bind(host);
			session.start("parent");
			await host.refresh("online");
			expect(listed(host)).toBe(true);
			session.shutdown();
			const sent = googleCalls.length;
			expect(sent).toBeGreaterThan(0);

			// Idle: the token is still valid, but no session uses the provider.
			await host.refresh("online");
			expect(listed(host)).toBe(true);

			// Another omp process (or a restart) on the same model cache.
			const next = catalog();
			bind(next);
			await next.refresh("online");
			expect(listed(next)).toBe(true);
			expect(googleCalls.length).toBe(sent);
		});
		expect(hostCalls).toEqual([]);
	});

	it("keeps the account roster when the idle token has expired", async () => {
		const { googleCalls } = await withEnv(DEFAULT, () => setup(30 * 60_000));
		await withEnv(DEFAULT, async () => {
			const host = catalog();
			const session = bind(host);
			session.start("parent");
			await host.refresh("online");
			session.shutdown();
			const sent = googleCalls.length;
			const [entry] = storage!.credentials.list(PROVIDER_ID);
			await storage!.credentials.set(PROVIDER_ID, [{ ...(entry!.credential as object), expires: Date.now() - 60_000 } as never]);
			const next = catalog();
			bind(next);
			await next.refresh("online");
			expect(listed(next)).toBe(true);
			expect(googleCalls.length).toBe(sent);
		});
	});

	it("lets a subagent resolve the parent's account model after an earlier subagent binding ended", async () => {
		const { googleCalls } = await withEnv(DEFAULT, () => setup(30 * 60_000));
		await withEnv(DEFAULT, async () => {
			const host = catalog();
			const parent = bind(host);
			parent.start("parent");
			await host.refresh("online");
			// A subagent session binds the extension again on the parent's catalog, then ends.
			const child = bind(host);
			child.start("child");
			child.shutdown();
			// The parent's next model-list fetch still goes out with the parent's login and keeps its roster.
			const before = googleCalls.length;
			await host.refreshDiscoverableProviders([PROVIDER_ID], "online");
			expect(googleCalls.length).toBe(before + 1);
			expect(googleCalls.at(-1)?.body).toEqual({ project: "project-0" });
			expect(listed(host)).toBe(true);
			// The next subagent resolves the parent's model from the same catalog.
			expect(host.find(PROVIDER_ID, NEON)?.provider).toBe(PROVIDER_ID);
		});
	});

	it("fetches the new account's roster once, with its project, in the refresh omp runs right after a sign-in", async () => {
		await withEnv(DEFAULT, () => setup(30 * 60_000));
		const google = recordGoogleRequests(index => {
			const url = google.calls[index]!.url;
			if (url.includes("/token")) {
				const idToken = `e30.${Buffer.from(JSON.stringify({ email: "account-1@example.test" })).toString("base64url")}.sig`;
				return Response.json({ access_token: "login-access", refresh_token: "login-refresh", expires_in: 3599, token_type: "Bearer", id_token: idToken });
			}
			if (url.includes(":loadCodeAssist")) {
				return Response.json({ currentTier: { id: "standard-tier" }, cloudaicompanionProject: "project-login" });
			}
			return Response.json(NEON_ROSTER);
		});
		const rosterFetches = () => google.calls.filter(call => call.url.endsWith(":fetchAvailableModels"));
		await withEnv(DEFAULT, async () => {
			const host = catalog();
			const { oauth } = bind(host);
			await host.refresh("online");
			// Before any roster: the bundled list, Hydrogen included.
			expect(listed(host, "gemini-4-hydrogen")).toBe(true);

			// The host's login: the provider's flow, then the credential stored, then a provider-scoped online refresh.
			const authUrl = Promise.withResolvers<URL>();
			const credentials = await oauth.login({
				onPrompt: async () => "yes",
				onAuth: (info: { url: string }) => authUrl.resolve(new URL(info.url)),
				onManualCodeInput: async () => {
					const url = await authUrl.promise;
					return `${url.searchParams.get("redirect_uri")}?code=login-code&state=${url.searchParams.get("state")}`;
				},
			});
			expect(rosterFetches()).toEqual([]);
			const [stored] = storage!.credentials.list(PROVIDER_ID);
			await storage!.credentials.set(PROVIDER_ID, [stored!.credential as never, { type: "oauth", ...credentials } as never]);
			await host.refreshProvider(PROVIDER_ID, "online");
			// The account's own roster replaces the bundled one: Neon stays, Hydrogen, not on it, goes.
			expect(listed(host)).toBe(true);
			expect(listed(host, "gemini-4-hydrogen")).toBe(false);
			expect(rosterFetches().map(call => [call.headers.get("authorization"), call.body])).toEqual([
				["Bearer login-access", { project: "project-login" }],
			]);

			// Once: later refreshes with no session using the provider send nothing.
			await host.refreshProvider(PROVIDER_ID, "online");
			expect(rosterFetches().length).toBe(1);
			expect(listed(host)).toBe(true);
		});
	});
});
