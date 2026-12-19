/** The `registerProvider` call for google-antigravity. */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ANTIGRAVITY_DAILY_ENDPOINT, BAN_RISK_NOTICE, PROVIDER_API, PROVIDER_ID, PROVIDER_NAME } from "./constants";
import { generateAntigravityImage } from "./images";
import { REGISTERED_ROWS, toModelConfig } from "./models/catalog";
import { fetchAntigravityModels } from "./models/discovery";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { antigravityApiKey, loginAntigravity, refreshAntigravityToken, refreshNotNeeded } from "./oauth";
import { refreshMode } from "./refresh-mode";
import { fetchRosterAfterSignIn, SessionRefresh } from "./session-refresh";
import { streamSimpleAntigravity } from "./transport/stream-simple";
import { antigravityUsageProvider } from "./usage";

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
};

let noticeShown = false;

export function registerAntigravityProvider(pi: ExtensionAPI): void {
	pi.logger.warn(BAN_RISK_NOTICE);
	// The account the session uses, kept fresh as agy keeps its own while it runs.
	const session = new SessionRefresh();
	pi.on("session_start", (_event, ctx) => {
		session.start(ctx);
		if (noticeShown || !ctx.hasUI) return;
		noticeShown = true;
		ctx.ui.notify(BAN_RISK_NOTICE, "warning");
	});
	pi.on("session_switch", (_event, ctx) => session.start(ctx));
	pi.on("session_shutdown", () => session.stop());
	pi.registerProvider(PROVIDER_ID, {
		api: PROVIDER_API,
		baseUrl: ANTIGRAVITY_DAILY_ENDPOINT,
		streamSimple: (model, context, options) => {
			session.used(typeof options?.apiKey === "string" ? options.apiKey : undefined);
			return streamSimpleAntigravity(model, context, options);
		},
		models: REGISTERED_ROWS.map(toModelConfig),
		fetchDynamicModels: apiKey => fetchAntigravityModels(apiKey, { session }),
		usage: antigravityUsageProvider,
		generateImage: generateAntigravityImage,
		rules: ANTIGRAVITY_RULES,
		oauth: {
			name: PROVIDER_NAME,
			login: async callbacks => {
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
	});
}

/** `refreshOnUseOnly` unless `OMP_ANTIGRAVITY_REFRESH=always` asks for omp's eager refresh. */
function onUseOnlyRefresh(): object {
	return refreshMode() === "always" ? {} : { refreshOnUseOnly: true };
}
