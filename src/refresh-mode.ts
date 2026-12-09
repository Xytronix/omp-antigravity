/**
 * `OMP_ANTIGRAVITY_REFRESH`: when google-antigravity access tokens are refreshed.
 *
 * - `session` (default): as Google's agy CLI does while it runs, for the one
 *   account an omp session uses, only while that session uses the provider.
 * - `always`: as omp refreshes its other OAuth providers, every stored account,
 *   in and outside sessions, for usage probes and model discovery too.
 * - `off`: only when a chat request needs a fresh token.
 */
export type RefreshMode = "session" | "always" | "off";

/** The configured mode; anything other than `always` or `off` is the default `session`. */
export function refreshMode(): RefreshMode {
	const value = process.env.OMP_ANTIGRAVITY_REFRESH?.trim().toLowerCase();
	return value === "always" || value === "off" ? value : "session";
}
