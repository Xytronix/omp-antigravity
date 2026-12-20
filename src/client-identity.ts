/**
 * Antigravity client identity on the Cloud Code Assist wire: User-Agent,
 * request headers, and the client-version lookup.
 *
 * The identity is the `agy` CLI's:
 * `antigravity/cli/<version> (aidev_client; os_type=<os>; arch=<arch>; cl=<cl>; auth_method=consumer[; purpose=<v>])`.
 * From live captures of agy 1.5.26 (2026-12-08) and 1.6.1 (2026-12-20) signed
 * in with a consumer OAuth token against a localhost stub: every Cloud Code
 * Assist call (generate, loadCodeAssist, onboarding, fetchAvailableModels,
 * quota) carries only `Authorization`, `Content-Type: application/json` and
 * the User-Agent, plus the `Accept-Encoding: gzip` Go's client adds
 * (`google-http.ts`): no `X-Aicode-*`, no `x-cloudaicompanion-trace-id`, no
 * `x-goog-api-client`, no `X-Goog-Ext-*`. {@link antigravityHeaders} builds
 * exactly that set for every call site. `X-Aicode-Account-Track` is named in
 * the binary but absent from both consumer captures, so it is never sent.
 *
 * The backend gates newer models on the client version, so the version tracks
 * agy's latest release through its public update manifest, as long as that
 * release is one whose `cl` was captured: version and `cl` always name a
 * build that exists.
 * Overrides: PI_AI_ANTIGRAVITY_VERSION / _CL / _OS / _ARCH / _AUTH_METHOD / _PURPOSE.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { googleFetch } from "./google-http";

/** Per-SKU request constants the native client sends, from the account's roster. */
export interface AntigravityModelWireProfile {
	/** Opaque `labels.model_enum` token (`fetchAvailableModels` `model`). */
	modelEnum?: string;
	/** Fixed `generationConfig.maxOutputTokens` the client always sends. */
	maxOutputTokens?: number;
	/** SKU thinking level; the native client sends it in preference to a budget. */
	thinkingLevel?: "LOW" | "MEDIUM" | "HIGH" | "xhigh";
	/** SKU thinking budget (`-1` is dynamic), sent when no level is advertised. */
	thinkingBudget?: number;
}

/** agy's auto-updater: `/<key>.json` answers `{version, url, sha512}`. */
const ANTIGRAVITY_CLI_MANIFEST_BASE_URL =
	"https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;

// ---------------------------------------------------------------------------
// Version lookup (stale-while-revalidate, never rejects)
// ---------------------------------------------------------------------------

type VersionResolver = (signal: AbortSignal) => Promise<string | null>;

interface VersionLookup {
	ensure(signal?: AbortSignal): Promise<void>;
	current(): string | undefined;
	resetForTest(): void;
}

const LOOKUP_TTL_MS = 60 * 60_000;
const LOOKUP_RETRY_MS = 10 * 60_000;
const LOOKUP_TIMEOUT_MS = 5_000;

/**
 * Makes a version available when possible. With no version yet it waits for
 * the lookup (bounded by its timeout); once known, a stale version refreshes in
 * the background. Failures keep the last good version and back off.
 */
function createVersionLookup(resolve: VersionResolver): VersionLookup {
	let version: string | undefined;
	let resolvedAt = 0;
	let failedAt: number | undefined;
	let inflight: Promise<void> | null = null;

	const lookup = async (): Promise<void> => {
		let resolved: string | null = null;
		try {
			resolved = await resolve(AbortSignal.timeout(LOOKUP_TIMEOUT_MS));
		} catch {
			// The last good (or pinned) version stays valid when the source is unreachable.
		} finally {
			inflight = null;
			if (resolved) {
				version = resolved;
				resolvedAt = Date.now();
				failedAt = undefined;
			} else {
				failedAt = Date.now();
			}
		}
	};

	const start = (now: number): Promise<void> | null => {
		if (inflight) return inflight;
		if (failedAt !== undefined && now - failedAt < LOOKUP_RETRY_MS) return null;
		inflight = lookup();
		return inflight;
	};

	return {
		ensure(signal?: AbortSignal): Promise<void> {
			if (signal?.aborted) return Promise.resolve();
			const now = Date.now();
			if (version !== undefined) {
				if (now - resolvedAt >= LOOKUP_TTL_MS) start(now);
				return Promise.resolve();
			}
			const pending = start(now);
			if (!pending) return Promise.resolve();
			if (!signal) return pending;
			const { promise: aborted, resolve: release } = Promise.withResolvers<void>();
			const onAbort = () => release();
			signal.addEventListener("abort", onAbort, { once: true });
			return Promise.race([pending, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
		},
		current: () => version,
		resetForTest() {
			version = undefined;
			resolvedAt = 0;
			failedAt = undefined;
			inflight = null;
		},
	};
}

/** Release from an agy CLI update manifest (`{version, url, sha512}`); null unless plain `MAJOR.MINOR.PATCH`. */
export function parseAntigravityCliManifestVersion(manifest: unknown): string | null {
	if (typeof manifest !== "object" || manifest === null || !("version" in manifest)) return null;
	const { version } = manifest;
	return typeof version === "string" && RELEASE_VERSION.test(version) ? version : null;
}

let muslRuntime: boolean | undefined;

function isMuslRuntime(): boolean {
	if (muslRuntime === undefined) {
		let header: { glibcVersionRuntime?: unknown } | undefined;
		try {
			const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: unknown } } | undefined;
			header = report?.header;
		} catch {
			header = undefined;
		}
		muslRuntime = header !== undefined && !header.glibcVersionRuntime;
	}
	return muslRuntime;
}

/** Update-manifest key of the agy build the host would run: `<os>_<arch>`, `_musl` on musl Linux. */
export function getAntigravityCliManifestKey(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
	musl: boolean = platform === "linux" && isMuslRuntime(),
): string {
	const build = getAntigravityPlatform(platform, arch);
	return `${build.os}_${build.arch}${build.os === "linux" && musl ? "_musl" : ""}`;
}

// agy's updater sends no header of its own.
const versionLookup = createVersionLookup(async signal => {
	const response = await googleFetch(`${ANTIGRAVITY_CLI_MANIFEST_BASE_URL}/${getAntigravityCliManifestKey()}.json`, {
		signal,
		client: "updater",
	});
	return response.ok ? parseAntigravityCliManifestVersion(await response.json()) : null;
});

/** A release as shipped: its version and the build changelist (`cl`) embedded in the binary. */
export interface AntigravityBuild {
	version: string;
	cl: string;
}

/**
 * agy releases whose `cl` was read from the shipped binary, newest first; the
 * first is the offline fallback. Add a row per release with
 * `scripts/agy-build-row.sh`.
 */
const BUILDS: readonly AntigravityBuild[] = [
	{ version: "1.6.1", cl: "1048171266" },
	{ version: "1.6.0", cl: "1046865824" },
	{ version: "1.5.26", cl: "1038183979" },
];

const unlistedWarned = new Set<string>();

/**
 * The release requests claim, so that version and `cl` always name a real
 * build: PI_AI_ANTIGRAVITY_VERSION, else the manifest's latest when it is a
 * captured build, else the newest captured build (logged once per release).
 * PI_AI_ANTIGRAVITY_CL replaces the `cl`.
 */
export function getAntigravityBuild(): AntigravityBuild {
	const pinned = process.env.PI_AI_ANTIGRAVITY_VERSION;
	const wanted = pinned || versionLookup.current();
	let build = BUILDS.find(candidate => candidate.version === wanted);
	if (!build) {
		build = pinned ? { version: pinned, cl: BUILDS[0]!.cl } : BUILDS[0]!;
		if (wanted && !unlistedWarned.has(wanted)) {
			unlistedWarned.add(wanted);
			logger.warn(
				pinned
					? `omp-antigravity: antigravity/cli/${pinned} is not a captured build; PI_AI_ANTIGRAVITY_VERSION is sent with the cl of ${BUILDS[0]!.version}`
					: `omp-antigravity: antigravity/cli/${wanted} is not a captured build yet; ${build.version} is sent until an update lists it`,
			);
		}
	}
	const cl = process.env.PI_AI_ANTIGRAVITY_CL;
	return cl ? { version: build.version, cl } : build;
}

/** Resolve agy's latest release (skipped when PI_AI_ANTIGRAVITY_VERSION pins one). */
export function ensureAntigravityVersion(signal?: AbortSignal): Promise<void> {
	if (process.env.PI_AI_ANTIGRAVITY_VERSION) return Promise.resolve();
	return versionLookup.ensure(signal);
}

/** Drops the discovered version and back-off; tests only. */
export function resetAntigravityVersionForTest(): void {
	versionLookup.resetForTest();
}

/**
 * The agy build the host would run: it follows the running arch
 * (`process.arch`, which under Rosetta is `x64`, like the helper build it
 * starts), in Go's spelling.
 */
export function getAntigravityPlatform(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): { os: string; arch: string } {
	const goArch = arch === "arm64" ? "arm64" : "amd64";
	if (platform === "darwin") return { os: "darwin", arch: goArch };
	if (platform === "win32") return { os: "windows", arch: goArch };
	return { os: "linux", arch: goArch };
}

/** Antigravity `User-Agent` value; rebuilt when the discovered version changes. */
export function getAntigravityUserAgent(): string {
	const { version, cl } = getAntigravityBuild();
	const host = getAntigravityPlatform();
	const os = process.env.PI_AI_ANTIGRAVITY_OS || host.os;
	const arch = process.env.PI_AI_ANTIGRAVITY_ARCH || host.arch;
	// A consumer sign-in reports `auth_method=consumer` (live capture).
	const authMethod = process.env.PI_AI_ANTIGRAVITY_AUTH_METHOD || "consumer";
	const purpose = process.env.PI_AI_ANTIGRAVITY_PURPOSE;
	const tail = `; auth_method=${authMethod}${purpose ? `; purpose=${purpose}` : ""}`;
	return `antigravity/cli/${version} (aidev_client; os_type=${os}; arch=${arch}; cl=${cl}${tail})`;
}

/**
 * The headers of every Cloud Code Assist call (generate, image, loadCodeAssist,
 * onboarding, fetchAvailableModels, quota), in the captured set. Go's
 * `net/http` in the helper adds `Accept-Encoding: gzip` and orders them on
 * the wire; no `Accept` is sent.
 */
export function antigravityHeaders(accessToken: string): Record<string, string> {
	return {
		Authorization: `Bearer ${accessToken}`,
		"Content-Type": "application/json",
		"User-Agent": getAntigravityUserAgent(),
	};
}

/** Envelope `userAgent` field: the captured CLI sends the bare product token. */
export const ANTIGRAVITY_ENVELOPE_USER_AGENT = "antigravity";

/** `labels.trajectory_source` the captured CLI sends. */
export const ANTIGRAVITY_TRAJECTORY_SOURCE = "CORTEX_TRAJECTORY_SOURCE_CLI";

/**
 * `X-Goog-Ext-525006001-Bin` value for a service-tier proto path, sent only
 * when PI_AI_ANTIGRAVITY_SERVICE_TIER names it: the captured gateway value
 * (`antigravity.cli_gateway.env_prod.tier_paid`) does not apply to user OAuth.
 */
export function encodeAntigravityServiceTierHeader(protoPath: string): string {
	const path = Buffer.from(protoPath, "utf8");
	const prefix = [0x0a];
	let length = path.length;
	while (length >= 0x80) {
		prefix.push((length & 0x7f) | 0x80);
		length >>>= 7;
	}
	prefix.push(length);
	return Buffer.concat([Buffer.from(prefix), path]).toString("base64");
}

/**
 * Offline fallback request constants for wire ids that carry no discovered
 * profile. Discovery owns current SKUs; this table is not extended.
 */
export const ANTIGRAVITY_MODEL_WIRE_PROFILES: Readonly<Record<string, AntigravityModelWireProfile>> = {
	"gemini-3.5-flash-extra-low": { modelEnum: "MODEL_PLACEHOLDER_M187", maxOutputTokens: 65536 },
	"gemini-3.5-flash-low": { modelEnum: "MODEL_PLACEHOLDER_M20", maxOutputTokens: 65536 },
	"gemini-3-flash-agent": { modelEnum: "MODEL_PLACEHOLDER_M132", maxOutputTokens: 65536 },
	"gemini-3.1-pro-low": { modelEnum: "MODEL_PLACEHOLDER_M36", maxOutputTokens: 65535 },
	"gemini-pro-agent": { modelEnum: "MODEL_PLACEHOLDER_M16", maxOutputTokens: 65535 },
	// Claude on daily-cloudcode-pa rejects maxOutputTokens > 64000 with a 400.
	"claude-sonnet-4-6": { maxOutputTokens: 64000 },
	"claude-opus-4-6-thinking": { maxOutputTokens: 64000 },
};

/** Request constants for `wireModelId`: the first discovered map that lists it, else the offline table. */
export function getAntigravityModelWireProfile(
	wireModelId: string,
	...discovered: (Readonly<Record<string, AntigravityModelWireProfile>> | undefined)[]
): AntigravityModelWireProfile | undefined {
	for (const profiles of discovered) {
		const profile = profiles?.[wireModelId];
		if (profile !== undefined) return profile;
	}
	return ANTIGRAVITY_MODEL_WIRE_PROFILES[wireModelId];
}
