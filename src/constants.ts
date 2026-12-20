/** The omp release this extension was built and tested against. */
export const TESTED_OMP_VERSION = "19.8.4";

/** The oldest omp release the extension registers on: older ones still export some internals with another contract. */
export const MIN_OMP_VERSION = "19.8.2";

/** Provider id the extension registers; the same id omp's former built-in provider used. */
export const PROVIDER_ID = "google-antigravity";

/** Extension-owned API id: built-in api names are reserved for the host. */
export const PROVIDER_API = "google-antigravity-ext";

/** Login display name. */
export const PROVIDER_NAME = "Google Antigravity (Gemini, Claude, GPT-OSS) (experimental, ban risk)";

/**
 * The supported routes every warning points to: Google's own `agy` CLI driven
 * over ACP by omp's built-in `antigravity-cli` provider, or an API key.
 */
export const SUPPORTED_ROUTES =
	"Supported instead: omp's built-in antigravity-cli provider (`omp login antigravity-cli`), which drives Google's official agy CLI over ACP, the route Google documents for third-party ACP clients; or zero-risk API access through `google` (GEMINI_API_KEY) or `google-vertex`.";

/** Shown at login and once per process when the provider registers. */
export const BAN_RISK_NOTICE = `omp-antigravity is EXPERIMENTAL and LIKELY TO GET THE GOOGLE ACCOUNT BANNED: it signs in to Antigravity's Cloud Code Assist backend from a third-party tool, which Google's terms do not allow. ${SUPPORTED_ROUTES}`;

/** The one Cloud Code Assist host: agy sends all of its traffic here. */
export const ANTIGRAVITY_DAILY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
