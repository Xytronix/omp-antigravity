/** The `registerProvider` call for google-antigravity. */
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ANTIGRAVITY_DAILY_ENDPOINT, BAN_RISK_NOTICE, PROVIDER_API, PROVIDER_ID, PROVIDER_NAME } from "./constants";
import { generateAntigravityImage } from "./images";
import { STATIC_ROWS, toModelConfig } from "./models/catalog";
import { fetchAntigravityModels } from "./models/discovery";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { antigravityApiKey, loginAntigravity, refreshAntigravityToken, refreshNotNeeded } from "./oauth";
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
	// omp hands discovery no handle on its credential store; every session context carries one.
	let hostAuth: AuthStorage | undefined;
	pi.on("session_start", (_event, ctx) => {
		hostAuth = ctx.modelRegistry.authStorage;
		if (noticeShown || !ctx.hasUI) return;
		noticeShown = true;
		ctx.ui.notify(BAN_RISK_NOTICE, "warning");
	});
	pi.registerProvider(PROVIDER_ID, {
		api: PROVIDER_API,
		baseUrl: ANTIGRAVITY_DAILY_ENDPOINT,
		streamSimple: streamSimpleAntigravity,
		models: STATIC_ROWS.map(toModelConfig),
		fetchDynamicModels: apiKey => fetchAntigravityModels(apiKey, { hostAuth }),
		usage: antigravityUsageProvider,
		generateImage: generateAntigravityImage,
		rules: ANTIGRAVITY_RULES,
		oauth: {
			name: PROVIDER_NAME,
			login: loginAntigravity,
			// The host passes `(credentials, signal, reason)` to an extension login's refresh.
			refreshToken: (credentials: OAuthCredentials, signal?: AbortSignal, reason?: string) =>
				refreshNotNeeded(credentials, reason) ? Promise.resolve(credentials) : refreshAntigravityToken(credentials, signal),
			getApiKey: antigravityApiKey,
		},
	});
}
