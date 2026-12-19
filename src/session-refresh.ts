/**
 * Token and model-list refresh for the one account an omp session uses, timed
 * as Google's agy CLI (1.5.26) times them while it runs:
 *
 * - agy treats its access token as expired 5 minutes before Google's expiry and
 *   refreshes it at the next use. An open agy uses its token at least every
 *   minute (an experiments poll), so it refreshes within a minute of that point
 *   while open, idle or not, and sends nothing once closed. The stored expiry
 *   already sits at that point, so the session refreshes there, through the
 *   host's refresh path, which stores the new token.
 * - agy fetches its model list at startup and every 6 minutes while open; the
 *   session has the host's discovery do the same.
 * - Nothing else agy repeats is of use here (experiments, admin controls,
 *   project lookups, telemetry); its quota summary follows chat requests, as
 *   omp's usage display does.
 *
 * This runs only while a session has the provider selected or has used it, and
 * stops when the session ends: with no session using the provider nothing is
 * sent. While the provider is paused nothing is sent; the next chat request
 * resumes it. `OMP_ANTIGRAVITY_REFRESH=off` turns it off.
 */
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import type { OAuthCredential } from "@oh-my-pi/pi-ai/auth/types";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { PROVIDER_ID } from "./constants";
import { providerCooldowns } from "./cooldown";
import { parseAntigravityCredentials } from "./credentials";
import { antigravityApiKey } from "./oauth";
import { refreshMode } from "./refresh-mode";

/** How often agy fetches its model list while it runs. */
export const MODEL_LIST_INTERVAL_MS = 6 * 60_000;

/** What the session needs from an extension context. */
export type SessionContext = Pick<ExtensionContext, "model" | "modelRegistry" | "sessionManager">;

/** A timer that does not keep the process alive. */
function timer(delayMs: number, run: () => void): NodeJS.Timeout {
	const handle = setTimeout(run, Math.max(0, delayMs));
	handle.unref();
	return handle;
}

/** The access token inside a bare or structured key; `undefined` for a malformed one, which the transport reports. */
function accessTokenOf(apiKey: string): string | undefined {
	if (!apiKey.trimStart().startsWith("{")) return apiKey;
	try {
		return parseAntigravityCredentials(apiKey).accessToken;
	} catch {
		return undefined;
	}
}

/**
 * The sessions of this process that have a context. Every extension binding
 * (each subagent session binds the extension again) keeps its own, while omp
 * keeps only the provider registration made last, whose discovery may outlive
 * the binding that made it.
 */
const liveSessions = new Set<SessionRefresh>();

/** How long after a sign-in its one model list fetch may still happen. */
const SIGN_IN_ROSTER_WINDOW_MS = 5 * 60_000;

/** The login just made in this process, until model discovery fetched its roster once. */
let signedIn: { key: string; until: number } | undefined;

/**
 * A login succeeded: the next model discovery (omp runs one right after
 * storing the login) fetches its account roster once with it, project
 * included, as agy fetches its model list right after sign-in.
 */
export function fetchRosterAfterSignIn(credentials: OAuthCredentials): void {
	signedIn = { key: antigravityApiKey(credentials), until: Date.now() + SIGN_IN_ROSTER_WINDOW_MS };
}

export class SessionRefresh {
	#ctx: SessionContext | undefined;
	/** The session has the provider selected or has used it. */
	#active = false;
	/** Stored row of the account the session uses. */
	#credentialId: number | undefined;
	#tokenTimer: NodeJS.Timeout | undefined;
	#modelTimer: NodeJS.Timeout | undefined;
	#refreshing: Promise<void> | undefined;
	#fetchingModels = false;
	#lastModelFetchMs = 0;

	/** `session_start` / `session_switch`: the session uses the provider when its model is one of ours. */
	start(ctx: SessionContext): void {
		this.stop();
		this.#ctx = ctx;
		liveSessions.add(this);
		if (ctx.model?.provider === PROVIDER_ID) this.#use(this.#sessionAccount());
	}

	/** A chat request with `apiKey`: the session uses the provider, with the account behind that key. */
	used(apiKey: string | undefined): void {
		if (!this.#ctx) return;
		const access = apiKey ? accessTokenOf(apiKey) : undefined;
		const credentialId = access === undefined ? undefined : this.#accountWithAccess(access);
		this.#use(credentialId ?? this.#credentialId ?? this.#sessionAccount());
	}

	/** `session_shutdown`: nothing more is sent for this session. */
	stop(): void {
		liveSessions.delete(this);
		this.#ctx = undefined;
		this.#active = false;
		this.#credentialId = undefined;
		this.#clearTimers();
	}

	/**
	 * The stored login model discovery uses instead of the key the host peeked:
	 * once right after a sign-in, that login; otherwise the account of a session
	 * that uses the provider (this binding's, else any other in the process), as
	 * stored; with `always`, that account or else the row behind the peeked key,
	 * refreshed first through the host when due. `undefined` leaves discovery
	 * with the peeked key.
	 */
	async discoveryKey(apiKey: string | undefined, signal?: AbortSignal): Promise<string | undefined> {
		const login = signedIn;
		signedIn = undefined;
		if (login && login.until > Date.now()) return login.key;
		const session = this.#discoverySession();
		const ctx = session === undefined ? undefined : session.#ctx;
		if (!session || !ctx) return undefined;
		const always = refreshMode() === "always";
		const sessionAccount = session.#active ? session.#credentialId : undefined;
		if (!always) {
			const credential = sessionAccount === undefined ? undefined : session.#stored(sessionAccount);
			return credential && antigravityApiKey(credential);
		}
		const credentialId = sessionAccount ?? (await session.#peekedAccount(ctx.modelRegistry.authStorage, apiKey));
		providerCooldowns.assertReady(PROVIDER_ID);
		const resolved = await ctx.modelRegistry.authStorage.oauth.accessById(PROVIDER_ID, credentialId, { signal });
		if (!resolved?.ok) throw new Error(`google-antigravity discovery skipped: ${resolved?.error ?? "the stored login was removed"}`);
		return resolved.apiKey;
	}

	/** Discovery fetched the roster with `accessToken`; for a session's account that is agy's model-list fetch. */
	rosterFetched(accessToken: string): void {
		for (const session of liveSessions) {
			if (session.#credentialId !== undefined && session.#stored(session.#credentialId)?.access === accessToken) {
				session.#lastModelFetchMs = Date.now();
			}
		}
	}

	/** This session if it uses the provider, else another live one that does, else any live one. */
	#discoverySession(): SessionRefresh | undefined {
		if (this.#active) return this;
		let fallback: SessionRefresh | undefined = this.#ctx ? this : undefined;
		for (const session of liveSessions) {
			if (session.#active) return session;
			fallback ??= session;
		}
		return fallback;
	}

	#use(credentialId: number | undefined): void {
		this.#active = true;
		if (credentialId !== undefined && credentialId !== this.#credentialId) {
			this.#credentialId = credentialId;
			this.#lastModelFetchMs = 0;
			this.#clearTimers();
		}
		if (this.#credentialId === undefined || refreshMode() === "off") return;
		if (!this.#tokenTimer && !this.#refreshing) this.#armToken();
		if (!this.#modelTimer && !this.#fetchingModels) this.#armModels();
	}

	#clearTimers(): void {
		clearTimeout(this.#tokenTimer);
		clearTimeout(this.#modelTimer);
		this.#tokenTimer = undefined;
		this.#modelTimer = undefined;
	}

	/** Refresh when the stored token reaches its stored expiry (Google's minus agy's 5 minutes). */
	#armToken(): void {
		clearTimeout(this.#tokenTimer);
		this.#tokenTimer = undefined;
		const expires = this.#credentialId === undefined ? undefined : this.#stored(this.#credentialId)?.expires;
		if (expires === undefined) return;
		this.#tokenTimer = timer(expires - Date.now(), () => {
			this.#tokenTimer = undefined;
			void this.#refreshToken();
		});
	}

	#refreshToken(): Promise<void> {
		this.#refreshing ??= this.#refreshOnce().finally(() => {
			this.#refreshing = undefined;
		});
		return this.#refreshing;
	}

	async #refreshOnce(): Promise<void> {
		const ctx = this.#ctx;
		const credentialId = this.#credentialId;
		if (!ctx || credentialId === undefined || providerCooldowns.isCooling(PROVIDER_ID)) return;
		// Refreshed since the timer was set (a chat request, another omp process): wait for the new expiry.
		const due = this.#stored(credentialId)?.expires;
		if (due !== undefined && due > Date.now()) return this.#armToken();
		// The host refreshes a token within its on-use window through the provider's hook and stores it.
		await ctx.modelRegistry.authStorage.oauth.accessById(PROVIDER_ID, credentialId).catch(() => undefined);
		if (this.#ctx !== ctx || this.#credentialId !== credentialId || this.#tokenTimer) return;
		// A refresh that left no valid token (refused, or the login removed) waits for the next chat request.
		const expires = this.#stored(credentialId)?.expires;
		if (expires !== undefined && expires > Date.now()) this.#armToken();
	}

	/** Have the host's discovery fetch the account's model list, at session start and every 6 minutes. */
	#armModels(): void {
		this.#modelTimer = timer(this.#lastModelFetchMs + MODEL_LIST_INTERVAL_MS - Date.now(), () => {
			this.#modelTimer = undefined;
			void this.#fetchModels();
		});
	}

	async #fetchModels(): Promise<void> {
		const ctx = this.#ctx;
		const credentialId = this.#credentialId;
		if (!ctx || credentialId === undefined || providerCooldowns.isCooling(PROVIDER_ID)) return;
		this.#fetchingModels = true;
		try {
			// The host's own startup discovery already uses the session's account.
			await ctx.modelRegistry.awaitBackgroundRefresh();
			if (Date.now() - this.#lastModelFetchMs >= MODEL_LIST_INTERVAL_MS) {
				// As agy's token source does, refresh a token past its stored expiry before the call.
				const expires = this.#stored(credentialId)?.expires;
				if (expires !== undefined && expires <= Date.now()) await this.#refreshToken();
				if (this.#ctx !== ctx || this.#credentialId !== credentialId) return;
				await ctx.modelRegistry.refreshDiscoverableProviders([PROVIDER_ID], "online").catch(() => undefined);
				// A skipped or failed fetch is tried again an interval later, as agy polls on.
				if (Date.now() - this.#lastModelFetchMs >= MODEL_LIST_INTERVAL_MS) this.#lastModelFetchMs = Date.now();
			}
		} finally {
			this.#fetchingModels = false;
		}
		if (this.#ctx === ctx && this.#credentialId === credentialId && !this.#modelTimer) this.#armModels();
	}

	#stored(credentialId: number): OAuthCredential | undefined {
		const credential = this.#ctx?.modelRegistry.authStorage.credentials
			.list(PROVIDER_ID)
			.find(entry => entry.id === credentialId)?.credential;
		return credential?.type === "oauth" ? credential : undefined;
	}

	#accountWithAccess(access: string): number | undefined {
		return this.#ctx?.modelRegistry.authStorage.credentials
			.list(PROVIDER_ID)
			.find(entry => entry.credential.type === "oauth" && entry.credential.access === access)?.id;
	}

	/** The account the host keeps for this session, or the only stored one; none until the host picks among several. */
	#sessionAccount(): number | undefined {
		const ctx = this.#ctx;
		if (!ctx) return undefined;
		const auth = ctx.modelRegistry.authStorage;
		const sticky = auth.sessions.sticky?.(PROVIDER_ID, ctx.sessionManager.getSessionId());
		if (sticky?.type === "oauth" && sticky.credentialId !== undefined) return sticky.credentialId;
		const accounts = auth.credentials.list(PROVIDER_ID).filter(entry => entry.credential.type === "oauth");
		return accounts.length === 1 ? accounts[0]!.id : undefined;
	}

	/** The stored row behind the key the host peeked (with none, the one its peek picks among expired ones). */
	async #peekedAccount(auth: AuthStorage, apiKey: string | undefined): Promise<number> {
		const access = apiKey === undefined ? await auth.keys.peek(PROVIDER_ID, { includeExpired: true }) : accessTokenOf(apiKey);
		if (!access) throw new Error("google-antigravity discovery skipped: no login");
		const credentialId = this.#accountWithAccess(access);
		if (credentialId === undefined) throw new Error("google-antigravity discovery skipped: no stored login holds the key omp passed");
		return credentialId;
	}
}
