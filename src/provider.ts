/** The `registerProvider` call for google-antigravity. */
import * as hostOAuth from "@oh-my-pi/pi-ai/oauth";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { ANTIGRAVITY_DAILY_ENDPOINT, BAN_RISK_NOTICE, PROVIDER_API, PROVIDER_ID, PROVIDER_NAME } from "./constants";
import { generateAntigravityImage } from "./images";
import { REGISTERED_ROWS, toModelConfig } from "./models/catalog";
import { fetchAntigravityModels } from "./models/discovery";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@oh-my-pi/pi-ai/oauth/types";
import type { Api, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { antigravityApiKey, loginAntigravity, refreshAntigravityToken, refreshNotNeeded } from "./oauth";
import { antigravityRanking } from "./ranking";
import { refreshMode } from "./refresh-mode";
import { fetchRosterAfterSignIn, SessionRefresh } from "./session-refresh";
import { streamSimpleAntigravity } from "./transport/stream-simple";
import { hostTranscribes, TRANSCRIPTION_ROWS, transcribeAntigravity } from "./transcribe";
import { antigravityUsageProvider } from "./usage";
import { searchAntigravity } from "./web-search";

/**
 * Provider-wide rule directives for google-antigravity that omp accepts. Class- and revision-scoped ones (Claude's image
 * clamp, prompt-cache lifetime, output ceiling, thinking modes) are carried on
 * the model rows and in the transport instead.
 */
export const ANTIGRAVITY_RULES: Readonly<Record<string, unknown>> = {
	// No size rejection up to a 64 MB body; Claude rows carry their own budget of 20.
	"image-count-budget": 60,
	// Routed wire profiles overwrite caller caps with fixed output limits.
	"preserves-max-output-tokens": false,
	// Every model here can search with Google; omp's hosted search tries the cheap one first.
	"web-search": "gemini",
	"web-search-model": "gemini-2.5-flash",
	// The same for image generation.
	"image-model": "gemini-3-pro-image",
	// Google fetches image links itself.
	"remote-image-urls": true,
};

let noticeShown = false;
let missingFeaturesLogged = false;

/** Forget that the missing features were logged; tests only. */
export function resetMissingFeaturesForTest(): void {
	missingFeaturesLogged = false;
}

/** What this omp cannot use of the extension, for one log line per process. */
function missingFeatures(ctx: Pick<ExtensionContext, "modelRegistry">): string[] {
	const { usage } = ctx.modelRegistry.authStorage;
	return [
		// A session on a worker thread sees neither method, which says nothing about the omp.
		...("providerFor" in usage && !("rankingFor" in usage) ? ["choosing the account with the most quota left"] : []),
		...(hostTranscribes() ? [] : ["speech to text"]),
		...("refreshesOnUseOnly" in hostOAuth ? [] : ["hiding idle accounts from the auth broker's refresh schedule"]),
	];
}

export function registerAntigravityProvider(pi: ExtensionAPI): void {
	pi.logger.warn(BAN_RISK_NOTICE);
	// The account the session uses, kept fresh as agy keeps its own while it runs.
	const session = new SessionRefresh();
	pi.on("session_start", (_event, ctx) => {
		session.start(ctx);
		if (!missingFeaturesLogged) {
			missingFeaturesLogged = true;
			const missing = missingFeatures(ctx);
			if (missing.length > 0) pi.logger.info(`omp-antigravity: a newer omp is needed for: ${missing.join("; ")}`);
		}
		if (noticeShown || !ctx.hasUI) return;
		noticeShown = true;
		ctx.ui.notify(BAN_RISK_NOTICE, "warning");
	});
	pi.on("session_switch", (_event, ctx) => session.start(ctx));
	pi.on("session_shutdown", () => session.stop());
	const transcribes = hostTranscribes();
	const config = {
		api: PROVIDER_API,
		baseUrl: ANTIGRAVITY_DAILY_ENDPOINT,
		streamSimple: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => {
			session.used(typeof options?.apiKey === "string" ? options.apiKey : undefined);
			return streamSimpleAntigravity(model, context, options);
		},
		models: [...REGISTERED_ROWS.map(toModelConfig), ...(transcribes ? TRANSCRIPTION_ROWS : [])],
		fetchDynamicModels: (apiKey: string | undefined) => fetchAntigravityModels(apiKey, { session }),
		usage: antigravityUsageProvider,
		// An omp without these two fields ignores them.
		ranking: antigravityRanking,
		transcribe: transcribeAntigravity,
		generateImage: generateAntigravityImage,
		webSearch: searchAntigravity,
		rules: ANTIGRAVITY_RULES,
		oauth: {
			name: PROVIDER_NAME,
			login: async (callbacks: OAuthLoginCallbacks) => {
				const credentials = await loginAntigravity(callbacks);
				fetchRosterAfterSignIn(credentials);
				return credentials;
			},
			// The host passes `(credentials, signal, reason)` to an extension login's refresh.
			refreshToken: (credentials: OAuthCredentials, signal?: AbortSignal, reason?: string) =>
				refreshNotNeeded(credentials, reason) ? Promise.resolve(credentials) : refreshAntigravityToken(credentials, signal),
			getApiKey: antigravityApiKey,
			// An omp that knows `refreshOnUseOnly` keeps idle accounts out of the broker sweep, usage probes, health
			// checks and credential selection; an older one ignores it and `refreshNotNeeded` still declines those
			// refreshes.
			...onUseOnlyRefresh(),
		},
	};
	pi.registerProvider(PROVIDER_ID, config);
}

/** `refreshOnUseOnly` unless `OMP_ANTIGRAVITY_REFRESH=always` asks for omp's eager refresh. */
function onUseOnlyRefresh(): object {
	return refreshMode() === "always" ? {} : { refreshOnUseOnly: true };
}
