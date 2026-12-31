/**
 * The session refresh against agy 1.5.26's measured timeline: agy refreshes its
 * access token 5 minutes before Google's expiry at its next use, which an open
 * agy makes every minute, idle or not; it fetches its model list at startup and
 * every 6 minutes; closed, it sends nothing. An omp session that uses the
 * provider does the same for its one account, through the host's refresh path
 * and the real helper (scripts/build-helper.sh, or OMP_ANTIGRAVITY_HELPER), to
 * a loopback server with a test certificate for Google's hosts behind a
 * loopback proxy. Google's token lifetime here is 302 s, so a stored token
 * (Google's expiry minus 5 minutes) lives 2 s.
 *
 * Time is real: the helper and the host's refresh path do real I/O, which Bun's
 * fake timers would stall (they also hold `Bun.sleep`). Requests that should
 * happen are awaited as they arrive; a check that nothing is sent has to wait
 * past the moment a timer would have fired.
 */
import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { Api, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { PROVIDER_ID } from "../src/constants";
import { ProviderCooldowns } from "../src/cooldown";
import { HelperProcess, setGoogleFetchForTesting } from "../src/google-http";
import { registerAntigravityProvider } from "../src/provider";
import {
	antigravityModel,
	clearCooldown,
	connectProxy,
	context,
	GOOGLEAPIS_TEST_TLS,
	helperBinary,
	helperEnv,
	OK_CHUNK,
	rawHttpServer,
	useTempStateDir,
} from "./helpers";

const SOURCE = "session-refresh-test";
const SESSION_ID = "session-1";
const STORED_LIFETIME_MS = 2_000;
/** Timer and request slack when comparing request times. */
const SLACK_MS = 100;
const ROSTER = JSON.stringify({ models: { "gemini-3.1-flash-lite": { displayName: "Gemini 3.1 Flash Lite (account roster)" } } });
const SSE = `data: ${JSON.stringify(OK_CHUNK)}\r\n\r\n`;

type Handler = (event: unknown, ctx: unknown) => unknown;
type StreamSimple = (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;

interface Received {
	/** Wall-clock time it arrived (`Date.now()`). */
	at: number;
	/** `<path> <bearer>`, or `token <refresh token>` for a token request. */
	what: string;
}

function summary(request: string): string {
	const [head = "", body = ""] = request.split("\r\n\r\n");
	const target = head.slice(0, head.indexOf("\r\n")).split(" ")[1] ?? "";
	if (target === "/token") return `token ${new URLSearchParams(body).get("refresh_token")}`;
	return `${target.replace("/v1internal:", "").replace("?alt=sse", "")} ${/\r\nAuthorization: Bearer (\S+)\r\n/.exec(head)?.[1]}`;
}

describe("session refresh", () => {
	let stateDir = "";
	let tempDir = "";
	let storage: AuthStorage | undefined;
	let registry: ModelRegistry | undefined;
	const cleanups: (() => void)[] = [];
	const savedMode = process.env.OMP_ANTIGRAVITY_REFRESH;

	beforeAll(() => {
		stateDir = useTempStateDir();
	});
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
		registry?.unregisterProvider(PROVIDER_ID);
		registry = undefined;
		unregisterCustomApis(SOURCE);
		storage?.close();
		storage = undefined;
		setGoogleFetchForTesting(undefined);
		clearCooldown(stateDir);
		if (savedMode === undefined) delete process.env.OMP_ANTIGRAVITY_REFRESH;
		else process.env.OMP_ANTIGRAVITY_REFRESH = savedMode;
		if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
	});

	/**
	 * A started session whose model is from `provider`, with `accounts` stored
	 * logins whose tokens reach their stored expiry `msLeft` from now, pinned to
	 * account `pinned` when set. Google answers on loopback: each token request
	 * mints `minted-<n>`, valid for 302 s.
	 */
	async function startSession(options: { provider: string; accounts?: number; msLeft: number; pinned?: number }) {
		const storedExpiry = Date.now() + options.msLeft;
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-antigravity-session-"));
		storage = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(tempDir, "auth.db")), {
			usageProviderResolver: () => undefined,
		});
		await storage.credentials.set(
			PROVIDER_ID,
			Array.from({ length: options.accounts ?? 1 }, (_, index) => ({
				type: "oauth" as const,
				access: `access-${index}`,
				refresh: `refresh-${index}`,
				expires: storedExpiry,
				projectId: `project-${index}`,
				email: `account-${index}@example.test`,
			})),
		);
		const ids = storage.credentials.list(PROVIDER_ID).map(row => row.id);
		if (options.pinned !== undefined) storage.sessions.pin(PROVIDER_ID, SESSION_ID, ids[options.pinned]!);

		const received: Received[] = [];
		const waiters: { count: number; resolve: () => void }[] = [];
		let minted = 0;
		const server = rawHttpServer(
			request => {
				received.push({ at: Date.now(), what: summary(request) });
				for (const waiter of waiters.filter(waiter => received.length >= waiter.count)) waiter.resolve();
				const body = request.startsWith("POST /token ")
					? JSON.stringify({ access_token: `minted-${++minted}`, expires_in: 300 + STORED_LIFETIME_MS / 1000, token_type: "Bearer" })
					: request.includes(":streamGenerateContent")
						? SSE
						: request.includes(":fetchAvailableModels")
							? ROSTER
							: "{}";
				const type = request.includes(":streamGenerateContent") ? "text/event-stream" : "application/json; charset=UTF-8";
				return `HTTP/1.1 200 OK\r\nContent-Type: ${type}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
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
		setGoogleFetchForTesting((input, init) => helper.request(String(input), init));

		const host = new ModelRegistry(storage, path.join(tempDir, "models.yml"), { cacheDbPath: path.join(tempDir, "models.db") });
		registry = host;
		const handlers = new Map<string, Handler>();
		let streamSimple: StreamSimple | undefined;
		registerAntigravityProvider({
			logger: { warn() {}, info() {} },
			on: (event: string, handler: Handler) => handlers.set(event, handler),
			registerProvider: (name: string, config: Parameters<ExtensionAPI["registerProvider"]>[1]) => {
				streamSimple = config.streamSimple as StreamSimple;
				host.registerProvider(name, config, SOURCE);
			},
		} as unknown as ExtensionAPI);
		const ctx = {
			hasUI: false,
			model: { provider: options.provider },
			modelRegistry: host,
			sessionManager: { getSessionId: () => SESSION_ID },
		};
		const emit = (event: string) => handlers.get(event)?.({ type: event }, ctx);
		cleanups.unshift(() => emit("session_shutdown"));
		await emit("session_start");
		return {
			host,
			storedExpiry,
			emit,
			received,
			requests: () => received.map(request => request.what),
			/** Resolves once `count` requests have arrived. */
			arrived: (count: number): Promise<void> => {
				const { promise, resolve } = Promise.withResolvers<void>();
				if (received.length >= count) resolve();
				else waiters.push({ count, resolve });
				return promise;
			},
			stored: (index: number) => {
				const credential = storage!.credentials.list(PROVIDER_ID).find(row => row.id === ids[index])?.credential;
				return credential?.type === "oauth" ? credential.access : undefined;
			},
			/**
			 * A chat request with the key the host resolves for the account (refreshed first inside its 60 s
			 * on-use window), then the provider's stream. A plain host resolve would refresh twice here: a
			 * 2 s stored lifetime is itself inside that window.
			 */
			chat: async (model: Model<Api>) => {
				const resolved = await storage!.oauth.accessById(PROVIDER_ID, ids[0]!);
				if (!resolved?.ok) throw new Error("no key");
				return streamSimple!(model, context, { apiKey: resolved.apiKey }).result();
			},
		};
	}

	it(
		"refreshes only the session's account, at each stored expiry while the session idles, and stops when it ends",
		async () => {
			const session = await startSession({ provider: PROVIDER_ID, accounts: 2, msLeft: 1_000, pinned: 1 });
			// As agy at startup: the model list with the still-valid token. Then a refresh at the stored
			// expiry and one stored lifetime later, each with nothing else around it.
			await session.arrived(3);
			const [models, first, second] = session.received;
			expect(session.requests()).toEqual(["fetchAvailableModels access-1", "token refresh-1", "token refresh-1"]);
			expect(models!.at).toBeLessThan(session.storedExpiry);
			expect(first!.at).toBeGreaterThanOrEqual(session.storedExpiry - SLACK_MS);
			expect(second!.at - first!.at).toBeGreaterThanOrEqual(STORED_LIFETIME_MS - SLACK_MS);
			// The host stored the first refresh before the timer set off the second.
			expect(session.stored(1)).toBe("minted-1");
			expect(session.stored(0)).toBe("access-0");
			await session.emit("session_shutdown");
			// The next refresh was due a stored lifetime after the last one.
			await Bun.sleep(STORED_LIFETIME_MS + 500);
			expect(session.requests()).toHaveLength(3);
		},
		15_000,
	);

	it(
		"starts at a chat request in a session that had another model: refresh on use, the model list, the stored-expiry refresh",
		async () => {
			const session = await startSession({ provider: "anthropic", msLeft: 30_000 });
			// Inside the host's 60 s on-use window: refreshed before the request, as agy refreshes at a use past its lead.
			const result = await session.chat(antigravityModel("gemini-3.1-pro"));
			expect(result.stopReason).toBe("stop");
			await session.arrived(4);
			const requests = session.requests();
			expect(requests[0]).toBe("token refresh-0");
			expect(requests.slice(1, 3).sort()).toEqual(["fetchAvailableModels minted-1", "streamGenerateContent minted-1"]);
			expect(requests[3]).toBe("token refresh-0");
			expect(session.received[3]!.at - session.received[0]!.at).toBeGreaterThanOrEqual(STORED_LIFETIME_MS - SLACK_MS);
			expect(session.stored(0)).toBe("minted-1");
		},
		15_000,
	);

	it(
		"sends nothing for a session that does not use the provider, discovery included",
		async () => {
			const session = await startSession({ provider: "anthropic", msLeft: 500 });
			// Past the stored expiry, when a session using the provider would refresh.
			await Bun.sleep(1_500);
			await session.host.refresh("online");
			expect(session.requests()).toEqual([]);
			expect(session.stored(0)).toBe("access-0");
		},
		10_000,
	);

	it(
		"sends nothing with OMP_ANTIGRAVITY_REFRESH=off",
		async () => {
			process.env.OMP_ANTIGRAVITY_REFRESH = "off";
			const session = await startSession({ provider: PROVIDER_ID, msLeft: 500 });
			await Bun.sleep(1_500);
			expect(session.requests()).toEqual([]);
			expect(session.stored(0)).toBe("access-0");
		},
		10_000,
	);

	it(
		"sends nothing while the provider is paused",
		async () => {
			new ProviderCooldowns().trip(PROVIDER_ID, "refusal");
			const session = await startSession({ provider: PROVIDER_ID, msLeft: -1_000 });
			await Bun.sleep(1_500);
			expect(session.requests()).toEqual([]);
			expect(session.stored(0)).toBe("access-0");
		},
		10_000,
	);

	it(
		"with OMP_ANTIGRAVITY_REFRESH=always, refreshes whenever the host asks and keeps the session's account fresh",
		async () => {
			process.env.OMP_ANTIGRAVITY_REFRESH = "always";
			const session = await startSession({ provider: PROVIDER_ID, msLeft: 1_000 });
			// The startup model list resolves the key through the host, which first refreshes a token inside
			// its 60 s on-use window, as for omp's other providers; then the stored-expiry refresh.
			await session.arrived(3);
			expect(session.requests()).toEqual(["token refresh-0", "fetchAvailableModels minted-1", "token refresh-0"]);
			expect(session.received[2]!.at - session.received[0]!.at).toBeGreaterThanOrEqual(STORED_LIFETIME_MS - SLACK_MS);
			expect(session.stored(0)).toBe("minted-1");
		},
		10_000,
	);
});
