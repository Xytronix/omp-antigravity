/**
 * The host's catalog refresh runs the provider's model discovery with the
 * stored credential. omp 19.4.9 peeks the key without the provider's
 * `getApiKey`, so discovery gets the bare stored access token: one inside the
 * host's on-use refresh window arrives as stored, an expired one does not
 * arrive at all. By default neither sends a request. With
 * OMP_ANTIGRAVITY_DISCOVERY_REFRESH the stored login comes from the session's
 * credential store, and the requests go through the real helper
 * (scripts/build-helper.sh, or OMP_ANTIGRAVITY_HELPER) to a loopback server
 * that presents a test certificate for Google's hosts behind a loopback proxy.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, unregisterCustomApis } from "@oh-my-pi/pi-ai";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { PROVIDER_ID } from "../src/constants";
import { ProviderCooldowns } from "../src/cooldown";
import { HelperProcess, setGoogleFetchForTesting } from "../src/google-http";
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
const OPT_IN = { OMP_ANTIGRAVITY_DISCOVERY_REFRESH: "1" };
const DEFAULT = { OMP_ANTIGRAVITY_DISCOVERY_REFRESH: undefined };
const ROSTER = JSON.stringify({ models: { "gemini-3.1-flash-lite": { displayName: "Gemini 3.1 Flash Lite (account roster)" } } });
const TOKEN = JSON.stringify({ access_token: "refreshed-access", expires_in: 3599, token_type: "Bearer" });

function requestLine(request: string): string {
	return request.slice(0, request.indexOf("\r\n"));
}

describe("host catalog refresh", () => {
	let stateDir = "";
	let tempDir = "";
	let storage: AuthStorage | undefined;
	let registry: ModelRegistry | undefined;
	const cleanups: (() => void)[] = [];

	beforeAll(() => {
		stateDir = useTempStateDir();
	});
	afterEach(() => {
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
		let sessionStart: ((event: unknown, ctx: unknown) => unknown) | undefined;
		registerAntigravityProvider({
			logger: { warn() {} },
			on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
				if (event === "session_start") sessionStart = handler;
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
		await sessionStart?.({ type: "session_start" }, { hasUI: false, modelRegistry: host });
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

	it("hands discovery a token inside the on-use refresh window as stored and keeps the bundled roster quietly", async () => {
		const { calls, keys, state, models } = await withEnv(DEFAULT, () => refreshCatalog(30_000));
		expect(keys).toEqual(["stored-access"]);
		expect(calls).toEqual([]);
		expect(state?.error).toBeUndefined();
		expect(models.length).toBeGreaterThan(0);
	});

	it("skips discovery with an expired token instead of refreshing it", async () => {
		const { calls, keys } = await withEnv(DEFAULT, () => refreshCatalog(-60_000));
		expect(keys).toEqual([undefined]);
		expect(calls).toEqual([]);
	});

	it("opted in, fetches the account roster through the helper with the stored login's project", async () => {
		const google = await loopbackGoogle();
		const { authDb, calls, keys, rosters, state } = await withEnv(OPT_IN, () => refreshCatalog(10 * 60_000, google.fetch));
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

	it("opted in, refreshes an expired token once through the host, which stores it, then fetches with it", async () => {
		const google = await loopbackGoogle();
		const { authDb, calls, keys, rosters, state } = await withEnv({ OMP_ANTIGRAVITY_DISCOVERY_REFRESH: "true" }, () =>
			refreshCatalog(-60_000, google.fetch),
		);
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

	it("opted in, sends nothing, not even a token refresh, while the provider is paused", async () => {
		new ProviderCooldowns().trip(PROVIDER_ID, "refusal");
		const { authDb, calls, keys, state } = await withEnv(OPT_IN, () => refreshCatalog(-60_000));
		expect(keys).toEqual([undefined]);
		expect(calls).toEqual([]);
		expect(state?.error).toContain("paused");
		expect(await storedAccess(authDb)).toBe("stored-access");
	});
});
