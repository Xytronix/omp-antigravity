/**
 * Google Antigravity OAuth.
 *
 * Login is agy's own sign-in (`agy acp --login`): an authorization-code grant
 * with PKCE whose redirect is Antigravity's hosted page, from which the user
 * pastes the code (or the page's full address) back, then Cloud Code Assist
 * project discovery: loadCodeAssist, onboarding to the free tier when the
 * account has no tier yet, and a second loadCodeAssist for the project and
 * tier. The stored credential and the API key keep the shapes of omp's former
 * built-in google-antigravity login, so credentials it stored keep working.
 * Requests to Google's OAuth and Cloud Code Assist endpoints go out as
 * Google's agy CLI sends them (see `google-http`).
 */
import * as AIError from "@oh-my-pi/pi-ai/error";
import { OAuthCallbackFlow } from "@oh-my-pi/pi-ai/oauth/callback-server";
import type { OAuthController, OAuthCredentials, OAuthLoginCallbacks } from "@oh-my-pi/pi-ai/oauth/types";
import { raceWithSignal } from "@oh-my-pi/pi-ai/utils/abort";
import { type } from "@oh-my-pi/omptype";
import { logger } from "@oh-my-pi/pi-utils";
import { antigravityHeaders, ensureAntigravityVersion } from "./client-identity";
import { type GoogleClient, type GoogleRequestInit, googleFetch } from "./google-http";
import { PROVIDER_ID, PROVIDER_NAME, SUPPORTED_ROUTES } from "./constants";
import { providerCooldowns } from "./cooldown";
import { refreshMode } from "./refresh-mode";
import { extractGoogleValidationUrl, formatGoogleValidationRequiredMessage } from "./validation";

/** Stored credential: the host's OAuth credential plus the account's reported Cloud Code Assist tier. */
export type AntigravityCredentials = OAuthCredentials & { userTier?: string };

// Antigravity's installed-app OAuth client (public by design).
const CLIENT_ID = atob(
	"MTA3MTAwNjA2MDU5MS10bWhzc2luMmgyMWxjcmUyMzV2dG9sb2poNGc0MDNlcC5hcHBzLmdvb2dsZXVzZXJjb250ZW50LmNvbQ==",
);
const CLIENT_SECRET = atob("R09DU1BYLUs1OEZXUjQ4NkxkTEoxbUxCOHNYQzR6NnFEQWY=");
const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
/** agy's redirect: Antigravity's hosted page, which shows the code to paste back. agy never listens on loopback for it. */
const REDIRECT_URI = "https://antigravity.google/oauth-callback";
/** The one header agy's Go OAuth client sets on token requests; Go adds Host, User-Agent, Content-Length and Accept-Encoding. */
const TOKEN_REQUEST_HEADERS = Object.freeze({ "Content-Type": "application/x-www-form-urlencoded" });
/** The scope Antigravity's Remote Agents (`aicode.googleapis.com`) require. */
export const AICODE_SCOPE = "https://www.googleapis.com/auth/aicode";
/** agy's scopes, in agy's order. */
const SCOPES = [
	"https://www.googleapis.com/auth/cloud-platform",
	"https://www.googleapis.com/auth/userinfo.email",
	"https://www.googleapis.com/auth/userinfo.profile",
	"https://www.googleapis.com/auth/cclog",
	"https://www.googleapis.com/auth/experimentsandconfigs",
	AICODE_SCOPE,
	"openid",
];
/**
 * Access tokens are stored as expiring this long before Google's `expires_in`:
 * agy 1.5.26 treats its token as expired 5 minutes early and refreshes it at
 * the next use, so the stored expiry is the moment agy would refresh.
 */
const EXPIRY_SKEW_MS = 300_000;

/** The login warning with the recommended routes, asked as a yes/no acknowledgement before any auth URL. */
export const LOGIN_WARNING = `EXPERIMENTAL, LIKELY TO GET THE ACCOUNT BANNED. Google's Antigravity terms do not allow signing in from third-party tools like omp, and Google has suspended accounts that did (see #18341). ${SUPPORTED_ROUTES}`;

const CLOUD_CODE_ASSIST_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const LOAD_CODE_ASSIST_URL = `${CLOUD_CODE_ASSIST_ENDPOINT}/v1internal:loadCodeAssist`;
const ONBOARD_USER_URL = `${CLOUD_CODE_ASSIST_ENDPOINT}/v1internal:onboardUser`;
const OPERATIONS_URL = `${CLOUD_CODE_ASSIST_ENDPOINT}/v1internal`;
const FREE_TIER_ID = "free-tier";
const ONBOARD_TIMEOUT_MS = 30_000;
const ONBOARD_POLL_INTERVAL_MS = 1_000;
/** Per-request timeout for the post-callback provisioning phase. */
const OAUTH_REQUEST_TIMEOUT_MS = 30_000;

/** Cloud Code Assist metadata sent by native Antigravity control-plane requests. */
export const ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA = Object.freeze({ ideType: "ANTIGRAVITY" });

// ---------------------------------------------------------------------------
// Shared fetch plumbing (google-oauth-shared)
// ---------------------------------------------------------------------------

function throwIfLoginCancelled(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new AIError.LoginCancelledError(`OAuth login cancelled: ${String(signal.reason)}`);
}

/** Helper fetch with the controller signal plus a per-request timeout, so a stalled endpoint fails login instead of hanging it. */
async function oauthFetch(url: string, init: GoogleRequestInit, options: { signal?: AbortSignal; timeoutMs?: number }): Promise<Response> {
	const timeoutMs = options.timeoutMs ?? OAUTH_REQUEST_TIMEOUT_MS;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const requestSignal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
	try {
		return await googleFetch(url, { ...init, signal: requestSignal });
	} catch (err) {
		throwIfLoginCancelled(options.signal);
		if (timeoutSignal.aborted) {
			throw new AIError.OAuthError(`Timed out after ${timeoutMs}ms waiting for ${url}`, {
				kind: "timeout",
				provider: PROVIDER_ID,
			});
		}
		throw err;
	}
}

// ---------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------

/** RFC 6749 refusal `error` code of a token-endpoint body. */
function refusalCode(body: unknown): string | undefined {
	if (!body || typeof body !== "object" || !("error" in body)) return undefined;
	const { error } = body;
	if (typeof error === "string") return error;
	if (error && typeof error === "object" && "type" in error && typeof error.type === "string") return error.type;
	return undefined;
}

/** A form body as Go's `url.Values.Encode` writes it: keys sorted, then `url.QueryEscape` (only `A-Za-z0-9-_.~` literal, space as `+`). */
export function goFormEncode(params: Record<string, string>): string {
	const escape = (value: string) =>
		encodeURIComponent(value)
			.replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
			.replace(/%20/g, "+");
	return Object.keys(params)
		.sort()
		.map(key => `${escape(key)}=${escape(params[key]!)}`)
		.join("&");
}

/**
 * The Go client agy sends each token request with: the code exchange goes
 * through golang.org/x/oauth2's default client (Go's default transport,
 * HTTP/2), a refresh through agy's API client (HTTP/1.1).
 */
const TOKEN_CLIENT: Readonly<Record<"token-exchange" | "token-refresh", GoogleClient>> = {
	"token-exchange": "updater",
	"token-refresh": "api",
};

/**
 * One token request. agy never sends a `scope` parameter here, and neither
 * does this: without it Google returns a token for the whole grant, so no
 * exchange or refresh can narrow it.
 */
async function postTokenRequest(
	params: Record<string, string>,
	kind: "token-exchange" | "token-refresh",
	signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
	let response: Response;
	try {
		response = await oauthFetch(
			TOKEN_URL,
			{ method: "POST", headers: TOKEN_REQUEST_HEADERS, body: goFormEncode(params), client: TOKEN_CLIENT[kind] },
			{ signal },
		);
	} catch (cause) {
		if (cause instanceof AIError.OAuthError || cause instanceof AIError.LoginCancelledError) throw cause;
		throw new AIError.OAuthError(`${PROVIDER_ID} request to ${TOKEN_URL} failed: ${String(cause)}`, {
			kind,
			provider: PROVIDER_ID,
			cause,
		});
	}
	const text = await response.text();
	let body: unknown;
	try {
		body = text.length > 0 ? JSON.parse(text) : undefined;
	} catch {
		body = undefined;
	}
	if (!response.ok) {
		throw new AIError.OAuthError(
			`${PROVIDER_ID} ${kind === "token-refresh" ? "token refresh" : "token exchange"} failed: ${response.status} ${text.slice(0, 500)}`,
			{ kind, provider: PROVIDER_ID, status: response.status, code: refusalCode(body) },
		);
	}
	if (!body || typeof body !== "object") {
		throw new AIError.OAuthError(`${PROVIDER_ID} token response is not JSON: ${text.slice(0, 500)}`, {
			kind: "validation",
			provider: PROVIDER_ID,
		});
	}
	return body as Record<string, unknown>;
}

/** Project a token response onto the credential fields (access, refresh, expiry, granted scopes). */
function mapTokenResponse(body: Record<string, unknown>, previousRefresh?: string): OAuthCredentials {
	const access = body.access_token;
	if (typeof access !== "string" || access.length === 0) {
		throw new AIError.OAuthError(`${PROVIDER_ID} token response missing access token: ${JSON.stringify(body).slice(0, 500)}`, {
			kind: "validation",
			provider: PROVIDER_ID,
		});
	}
	const seconds = body.expires_in;
	if (typeof seconds !== "number" || !Number.isFinite(seconds)) {
		throw new AIError.OAuthError(`${PROVIDER_ID} token response missing expires_in`, {
			kind: "validation",
			provider: PROVIDER_ID,
		});
	}
	const refresh = typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : previousRefresh;
	const credentials: OAuthCredentials = { access, refresh: refresh ?? "", expires: Date.now() + seconds * 1000 - EXPIRY_SKEW_MS };
	if (typeof body.scope === "string" && body.scope) credentials.scope = body.scope;
	return credentials;
}

/**
 * The account email from the token response's OpenID `id_token`, as agy
 * reads it after sign-in instead of asking userinfo. The token comes straight
 * from Google's token endpoint, so its payload is read without verification.
 */
export function idTokenEmail(body: Record<string, unknown>): string | undefined {
	const idToken = body.id_token;
	if (typeof idToken !== "string") return undefined;
	const payload = idToken.split(".")[1];
	if (!payload) return undefined;
	try {
		const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
		if (claims && typeof claims === "object" && "email" in claims && typeof claims.email === "string" && claims.email) {
			return claims.email;
		}
	} catch {
		// A malformed id_token leaves the email unset.
	}
	return undefined;
}

/** Whether a recorded grant lacks the aicode scope; a credential stored before scopes were recorded is unknown, not lacking. */
export function lacksAicodeScope(scope: string | undefined): boolean {
	return scope !== undefined && !scope.split(/\s+/).includes(AICODE_SCOPE);
}

/** Accounts this process already told about a grant without aicode. */
const aicodeWarned = new Set<string>();

function aicodeMissingMessage(email: string | undefined): string {
	return `${PROVIDER_ID}: the sign-in${email ? ` of ${email}` : ""} has no aicode permission, which agy's sign-in has and Antigravity Remote Agents require. Run \`omp login ${PROVIDER_ID}\` again and allow every permission Google asks for.`;
}

/** Logs, once per account and process, that a grant lacks aicode. */
function warnIfAicodeMissing(credentials: OAuthCredentials): void {
	if (!lacksAicodeScope(credentials.scope)) return;
	const account = credentials.email ?? credentials.projectId ?? credentials.refresh;
	if (aicodeWarned.has(account)) return;
	aicodeWarned.add(account);
	logger.warn(aicodeMissingMessage(credentials.email));
}

// ---------------------------------------------------------------------------
// Cloud Code Assist project discovery / onboarding
// ---------------------------------------------------------------------------

interface CloudCodeContext {
	headers: Record<string, string>;
	signal?: AbortSignal;
}

const userTierSchema = type({ "id?": "string" });
const ineligibleTierSchema = type({ "tierId?": "string", "reasonMessage?": "string", "validationUrl?": "string" });
const loadCodeAssistResponseSchema = type({
	"currentTier?": userTierSchema.or("null"),
	"paidTier?": userTierSchema.or("null"),
	"allowedTiers?": userTierSchema.array(),
	"ineligibleTiers?": ineligibleTierSchema.array(),
	"cloudaicompanionProject?": "string",
});
type LoadCodeAssistResponse = typeof loadCodeAssistResponseSchema.infer;
const operationErrorSchema = type({ "code?": "number", "message?": "string" });
type OperationError = typeof operationErrorSchema.infer;
const onboardOperationSchema = type({
	"name?": "string",
	"done?": "boolean",
	"error?": operationErrorSchema.or("null"),
	"response?": type({ "@type": "string", "cloudaicompanionProject?": "string" }).or("null"),
});
type OnboardOperation = typeof onboardOperationSchema.infer;

function provisioningError(message: string, extra?: { status?: number; cause?: unknown }): AIError.OAuthError {
	return new AIError.OAuthError(message, { kind: "discovery", provider: PROVIDER_ID, ...extra });
}

function parseLoadCodeAssistResponse(payload: unknown): LoadCodeAssistResponse {
	const result = loadCodeAssistResponseSchema(payload);
	if (result instanceof type.errors) throw provisioningError(`failed to unmarshal LoadCodeAssistResponse: ${result.summary}`);
	return result;
}

function parseOnboardOperation(payload: unknown): OnboardOperation {
	const result = onboardOperationSchema(payload);
	if (result instanceof type.errors) throw provisioningError(`failed to unmarshal OnboardUser operation: ${result.summary}`);
	return result;
}

function extractProjectId(payload: LoadCodeAssistResponse): string | undefined {
	const projectId = payload.cloudaicompanionProject;
	return projectId && projectId.length > 0 ? projectId : undefined;
}

function hasMessageField(payload: LoadCodeAssistResponse, field: "currentTier" | "paidTier"): boolean {
	return payload[field] !== undefined && payload[field] !== null;
}

function assertFreeTierEligible(payload: LoadCodeAssistResponse): void {
	if (payload.allowedTiers?.some(tier => tier.id === FREE_TIER_ID) === true) return;
	const tier = payload.ineligibleTiers?.find(candidate => candidate.tierId === FREE_TIER_ID);
	if (!tier?.reasonMessage) return;
	const validation = tier.validationUrl ? `\n${tier.validationUrl}` : "";
	throw provisioningError(`${tier.reasonMessage}${validation}`);
}

async function requestCloudCodeAssist(
	context: CloudCodeContext,
	request: { label: string; url: string; method: "GET" | "POST"; body?: string; timeoutMs?: number },
): Promise<unknown> {
	throwIfLoginCancelled(context.signal);
	const init: RequestInit =
		request.body === undefined
			? { method: request.method, headers: context.headers }
			: { method: request.method, headers: context.headers, body: request.body };
	const response = await oauthFetch(request.url, init, { signal: context.signal, timeoutMs: request.timeoutMs });
	if (response.status !== 200) {
		const errorText = await response.text();
		throw provisioningError(`${request.label} failed: ${response.status} ${response.statusText}: ${errorText}`, {
			status: response.status,
		});
	}
	return response.json();
}

/**
 * Optional control-plane fields whose user-OAuth values are unverified:
 * PI_AI_ANTIGRAVITY_LOAD_MODE sets `mode` (loadCodeAssist only) and
 * PI_AI_ANTIGRAVITY_AUTH_METHOD sets `authMethod`. Never defaulted.
 */
function controlPlaneFields(request: "loadCodeAssist" | "onboardUser"): Record<string, string> {
	const mode = request === "loadCodeAssist" ? process.env.PI_AI_ANTIGRAVITY_LOAD_MODE : undefined;
	const authMethod = process.env.PI_AI_ANTIGRAVITY_AUTH_METHOD;
	return { ...(mode ? { mode } : {}), ...(authMethod ? { authMethod } : {}) };
}

async function loadCodeAssist(context: CloudCodeContext): Promise<LoadCodeAssistResponse> {
	const post = async (body: Record<string, unknown>) =>
		parseLoadCodeAssistResponse(
			await requestCloudCodeAssist(context, {
				label: "loadCodeAssist",
				url: LOAD_CODE_ASSIST_URL,
				method: "POST",
				body: JSON.stringify(body),
			}),
		);
	let payload = await post({ metadata: ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA, ...controlPlaneFields("loadCodeAssist") });
	const projectId = extractProjectId(payload);
	if (!hasMessageField(payload, "paidTier") && projectId) {
		payload = await post({
			cloudaicompanionProject: projectId,
			metadata: ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA,
			...controlPlaneFields("loadCodeAssist"),
		});
	}
	return payload;
}

function remainingOnboardTime(deadline: number): number {
	const remaining = deadline - Date.now();
	if (remaining > 0) return remaining;
	throw new AIError.OAuthError(`onboardUser timed out after ${ONBOARD_TIMEOUT_MS}ms`, {
		kind: "timeout",
		provider: PROVIDER_ID,
	});
}

function describeOperationError(error: OperationError): string {
	if (error.message) return typeof error.code === "number" ? `${error.code}: ${error.message}` : error.message;
	return JSON.stringify(error) ?? String(error);
}

async function onboardUser(context: CloudCodeContext): Promise<void> {
	const deadline = Date.now() + ONBOARD_TIMEOUT_MS;
	let operation = parseOnboardOperation(
		await requestCloudCodeAssist(context, {
			label: "onboardUser",
			url: ONBOARD_USER_URL,
			method: "POST",
			body: JSON.stringify({
				tierId: FREE_TIER_ID,
				metadata: ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA,
				...controlPlaneFields("onboardUser"),
			}),
			timeoutMs: remainingOnboardTime(deadline),
		}),
	);
	while (true) {
		if (operation.done === true) {
			if (operation.error !== undefined && operation.error !== null) {
				throw provisioningError(`OnboardUser operation failed: ${describeOperationError(operation.error)}`);
			}
			if (operation.response === undefined || operation.response === null) {
				throw provisioningError("failed to unmarshal OnboardUserResponse");
			}
			return;
		}
		await raceWithSignal(Bun.sleep(Math.min(ONBOARD_POLL_INTERVAL_MS, remainingOnboardTime(deadline))), context.signal);
		throwIfLoginCancelled(context.signal);
		const operationName = operation.name ?? "";
		if (operationName.length === 0) throw provisioningError("onboardUser returned an operation without a name");
		operation = parseOnboardOperation(
			await requestCloudCodeAssist(context, {
				label: "onboardUser operation",
				url: `${OPERATIONS_URL}/${operationName}`,
				method: "GET",
				timeoutMs: remainingOnboardTime(deadline),
			}),
		);
	}
}

/** Onboarded Cloud Code Assist project and the account's reported tier. */
export interface DiscoveredProject {
	projectId: string;
	/** `currentTier.id` of the final `loadCodeAssist` response, when reported. */
	userTier?: string;
}

export async function discoverProject(
	accessToken: string,
	options: { onProgress?: (message: string) => void; signal?: AbortSignal } = {},
): Promise<DiscoveredProject> {
	const { onProgress, signal } = options;
	// Resolve the client version first, so every control-plane call sends the same one.
	await ensureAntigravityVersion(signal);
	const context: CloudCodeContext = {
		headers: antigravityHeaders(accessToken),
		signal,
	};
	onProgress?.("Checking Cloud Code Assist account status...");
	try {
		const initial = await loadCodeAssist(context);
		assertFreeTierEligible(initial);
		if (!hasMessageField(initial, "currentTier")) {
			onProgress?.("Provisioning the Antigravity free tier...");
			await onboardUser(context);
		}
		onProgress?.("Refreshing Cloud Code Assist project...");
		const refreshed = await loadCodeAssist(context);
		const projectId = extractProjectId(refreshed);
		if (projectId) {
			const userTier = refreshed.currentTier?.id;
			return userTier ? { projectId, userTier } : { projectId };
		}
		throw provisioningError("loadCodeAssist did not return a cloudaicompanionProject");
	} catch (error) {
		throwIfLoginCancelled(signal);
		if (error instanceof AIError.LoginCancelledError || error instanceof AIError.OAuthError) throw error;
		throw provisioningError(
			`Could not discover an Antigravity project. ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
}

// ---------------------------------------------------------------------------
// Login / refresh / API key
// ---------------------------------------------------------------------------

/** Shown with the sign-in link, after agy's own wording. */
const PASTE_INSTRUCTIONS =
	"Sign in with Google in your browser, then paste the authorization code, or the full address of the page you land on.";

/** A controller that can take the pasted code: the host's paste prompt, or a plain prompt where the host has none. */
function pasteController(callbacks: OAuthLoginCallbacks): OAuthController {
	if (callbacks.onManualCodeInput) return callbacks;
	return {
		onAuth: info => callbacks.onAuth(info),
		onProgress: message => callbacks.onProgress?.(message),
		onPrompt: prompt => callbacks.onPrompt(prompt),
		onManualCodeInput: () =>
			callbacks.onPrompt({ message: "Paste the authorization code, or the full address of the page you land on", placeholder: "authorization code" }),
		signal: callbacks.signal,
		fetch: callbacks.fetch,
	};
}

class AntigravityLoginFlow extends OAuthCallbackFlow {
	#verifier = "";

	constructor(ctrl: OAuthController) {
		// agy binds no listener: Google redirects to Antigravity's page and the user pastes the code back.
		super(ctrl, { preferredPort: 0, redirectUri: REDIRECT_URI, manualInputOnly: true, allowPortFallback: false });
	}

	/** agy's state: 16 random bytes, base64url without padding. */
	override generateState(): string {
		return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
	}

	/**
	 * agy's authorize URL: golang.org/x/oauth2's parameters, keys sorted and
	 * escaped as Go's `url.Values.Encode` writes them, with its PKCE (a 32-byte
	 * verifier and its S256 challenge).
	 */
	async generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string; instructions?: string }> {
		this.#verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
		const query = goFormEncode({
			access_type: "offline",
			client_id: CLIENT_ID,
			code_challenge: Bun.SHA256.hash(this.#verifier, "base64url"),
			code_challenge_method: "S256",
			prompt: "consent",
			redirect_uri: redirectUri,
			response_type: "code",
			scope: SCOPES.join(" "),
			state,
		});
		return { url: `${AUTHORIZE_URL}?${query}`, instructions: PASTE_INSTRUCTIONS };
	}

	async exchangeToken(code: string, _state: string, redirectUri: string): Promise<OAuthCredentials> {
		const signal = this.ctrl.signal;
		throwIfLoginCancelled(signal);
		const body = await postTokenRequest(
			{
				client_id: CLIENT_ID,
				client_secret: CLIENT_SECRET,
				code,
				code_verifier: this.#verifier,
				grant_type: "authorization_code",
				redirect_uri: redirectUri,
			},
			"token-exchange",
			signal,
		);
		throwIfLoginCancelled(signal);
		if (typeof body.refresh_token !== "string" || body.refresh_token === "") {
			throw new AIError.OAuthError("No refresh token received. Please try again.", {
				kind: "validation",
				provider: PROVIDER_ID,
			});
		}
		const credentials = mapTokenResponse(body);
		const email = idTokenEmail(body);
		if (email) credentials.email = email;
		let discovered: DiscoveredProject;
		try {
			discovered = await discoverProject(credentials.access, { onProgress: this.ctrl.onProgress, signal });
		} catch (error) {
			const validationUrl = extractGoogleValidationUrl(error instanceof Error ? error.message : String(error));
			if (!validationUrl) throw error;
			throw new AIError.OAuthError(formatGoogleValidationRequiredMessage(validationUrl, "sign in again", credentials.email), {
				kind: "validation",
				provider: PROVIDER_ID,
			});
		}
		const signedIn = { ...credentials, ...discovered };
		if (lacksAicodeScope(signedIn.scope)) this.ctrl.onProgress?.(aicodeMissingMessage(signedIn.email));
		warnIfAicodeMissing(signedIn);
		return signedIn;
	}
}

/** Interactive login: risk acknowledgement, then agy's sign-in with the pasted code, then project discovery. */
export async function loginAntigravity(callbacks: OAuthLoginCallbacks): Promise<AntigravityCredentials> {
	const answer = await callbacks.onPrompt({
		message: `${PROVIDER_NAME}: use at your own risk\n\n${LOGIN_WARNING}\n\nType "yes" to accept the risk and continue`,
		placeholder: "yes",
		riskAcknowledgement: true,
	});
	if (answer.trim().toLowerCase() !== "yes") throw new AIError.LoginCancelledError();
	return new AntigravityLoginFlow(pasteController(callbacks)).login();
}

/** The host refreshes on use when an access token is this close to expiry (`OAUTH_REFRESH_SKEW_MS`). */
const ON_USE_REFRESH_SKEW_MS = 60_000;

/**
 * Whether a refresh the host asks for should leave the credential as it is.
 * The cooldown latch holds back every request to Google, token refreshes
 * included. With `OMP_ANTIGRAVITY_REFRESH=always` every other refresh goes
 * through, as for omp's other OAuth providers. Otherwise a usage probe never
 * refreshes, and a proactive refresh of a token still valid beyond the host's
 * on-use window is the auth broker's background sweep, which would refresh
 * every pooled account from one host with no request behind it. Auth recovery
 * (a 401) always refreshes.
 */
export function refreshNotNeeded(credentials: OAuthCredentials, reason: string | undefined, nowMs = Date.now()): boolean {
	if (providerCooldowns.isCooling(PROVIDER_ID)) return true;
	if (refreshMode() === "always") return false;
	if (reason === "usage-probe") return true;
	return reason === undefined && credentials.expires - nowMs > ON_USE_REFRESH_SKEW_MS;
}

/**
 * Refresh-token grant. A refresh never reports the project or tier, so both
 * carry over from the stored credential, which must already have a project.
 * Google reports the grant's scopes with the new token; a grant without
 * aicode (a sign-in from before this extension asked for it) is logged once.
 */
export async function refreshAntigravityToken(credentials: OAuthCredentials, signal?: AbortSignal): Promise<AntigravityCredentials> {
	const stored = credentials as AntigravityCredentials;
	if (!stored.projectId) {
		throw new AIError.OAuthError("google-antigravity credentials have no projectId; use /login to sign in again", {
			kind: "validation",
			provider: PROVIDER_ID,
		});
	}
	const body = await postTokenRequest(
		{
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
			grant_type: "refresh_token",
			refresh_token: stored.refresh,
		},
		"token-refresh",
		signal,
	);
	const refreshed: AntigravityCredentials = {
		...stored,
		...mapTokenResponse(body, stored.refresh),
		projectId: stored.projectId,
		...(stored.userTier ? { userTier: stored.userTier } : {}),
	};
	warnIfAicodeMissing(refreshed);
	return refreshed;
}

/**
 * The structured API key: the JSON-encoded credential the
 * transport, discovery, usage, and image paths parse.
 */
export function antigravityApiKey(credentials: OAuthCredentials): string {
	const creds = credentials as AntigravityCredentials;
	return JSON.stringify({
		apiEndpoint: creds.apiEndpoint,
		token: creds.access,
		enterpriseUrl: creds.enterpriseUrl,
		projectId: creds.projectId,
		userTier: creds.userTier,
		refreshToken: creds.refresh,
		expiresAt: creds.expires,
		email: creds.email,
		accountId: creds.accountId,
	});
}
