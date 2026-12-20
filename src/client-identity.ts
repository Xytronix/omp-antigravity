/**
 * Antigravity client identity on the Cloud Code Assist wire: User-Agent,
 * client headers, and the client-version lookup.
 *
 * Two native subclients share the wire, selected by PI_AI_ANTIGRAVITY_SUBCLIENT:
 * the `agy` CLI (default) and the `antigravity/hub` IDE app (`hub`). Both build
 * `<token>/<version> (aidev_client; os_type=<os>; arch=<arch>; cl=<cl>[; auth_method=<v>][; purpose=<v>])`.
 *
 * CLI (default), from a live capture of agy 1.5.26 signed in with a consumer
 * OAuth token against a localhost stub (2026-12-08). Every Cloud Code Assist
 * call (generate, loadCodeAssist, onboarding, fetchAvailableModels, quota)
 * carries only `Authorization`, `Content-Type: application/json` and
 * `User-Agent: antigravity/cli/1.5.26 (aidev_client; os_type=linux; arch=arm64; cl=1038183979; auth_method=consumer)`,
 * plus the `Accept-Encoding: gzip` Go's client adds (`google-http.ts`):
 * no `X-Aicode-*`, no `x-cloudaicompanion-trace-id`, no `x-goog-api-client`.
 * `auth_method=consumer` is therefore sent by default for the CLI.
 *
 * Hub: the 2.41.3 language server embeds `changelist 1047239238`; its header
 * names (`X-Aicode-Request-Id`, `X-Aicode-Prompt-Id`, `X-Aicode-Trajectory-Id`,
 * `x-cloudaicompanion-trace-id`) come from static analysis and are sent only
 * for the hub subclient, which sends no `auth_method` unless configured.
 * Both builds also carry an `X-Aicode-Account-Track` header (new since agy
 * 1.5.21) that the consumer capture does not send: it is never sent.
 *
 * The backend gates newer models on the client version, so the version tracks
 * the selected subclient's latest release through its public update manifest,
 * as long as that release is one whose `cl` was captured: version and `cl`
 * always name a build that exists.
 * Overrides: PI_AI_ANTIGRAVITY_VERSION / _CL / _OS / _ARCH / _AUTH_METHOD / _PURPOSE.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { googleFetch } from "./google-http";

export type AntigravitySubclient = "hub" | "cli";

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

const ANTIGRAVITY_HUB_MANIFEST_URL =
	"https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-arm64-mac.yml";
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

/** Client version from an electron-builder update manifest; null without a well-formed `version:` line. */
export function parseAntigravityManifestVersion(yamlText: string): string | null {
	for (const line of yamlText.split(/\r?\n/)) {
		const match = /^\s*version\s*:\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))\s*(?:#.*)?$/.exec(line);
		if (!match) continue;
		const version = (match[1] ?? match[2] ?? match[3] ?? "").trim();
		return RELEASE_VERSION.test(version) ? version : null;
	}
	return null;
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
	const build = getAntigravityPlatform(platform, "cli", arch);
	return `${build.os}_${build.arch}${build.os === "linux" && musl ? "_musl" : ""}`;
}

const hubVersionLookup = createVersionLookup(async signal => {
	const response = await googleFetch(ANTIGRAVITY_HUB_MANIFEST_URL, {
		headers: { "Cache-Control": "no-cache", "User-Agent": "electron-builder" },
		signal,
		client: "updater",
	});
	return response.ok ? parseAntigravityManifestVersion(await response.text()) : null;
});

// agy's updater sends no header of its own.
const cliVersionLookup = createVersionLookup(async signal => {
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

interface SubclientProfile {
	token: string;
	/**
	 * Releases whose `cl` was read from the shipped binary, newest first; the
	 * first is the offline fallback. Add a row per agy release with
	 * `scripts/agy-build-row.sh`.
	 */
	builds: readonly AntigravityBuild[];
	lookup: VersionLookup;
}

const SUBCLIENTS: Readonly<Record<AntigravitySubclient, SubclientProfile>> = {
	// The 2.41.3 language server embeds `changelist 1047239238`.
	hub: { token: "antigravity/hub", builds: [{ version: "2.41.3", cl: "1047239238" }], lookup: hubVersionLookup },
	cli: {
		token: "antigravity/cli",
		builds: [
			{ version: "1.6.1", cl: "1048171266" },
			{ version: "1.6.0", cl: "1046865824" },
			{ version: "1.5.26", cl: "1038183979" },
		],
		lookup: cliVersionLookup,
	},
};

export function getAntigravitySubclient(): AntigravitySubclient {
	return process.env.PI_AI_ANTIGRAVITY_SUBCLIENT === "hub" ? "hub" : "cli";
}

const unlistedWarned = new Set<string>();

/**
 * The release requests claim, so that version and `cl` always name a real
 * build: PI_AI_ANTIGRAVITY_VERSION, else the manifest's latest when it is a
 * captured build, else the newest captured build (logged once per release).
 * PI_AI_ANTIGRAVITY_CL replaces the `cl`.
 */
export function getAntigravityBuild(): AntigravityBuild {
	const { token, builds, lookup } = SUBCLIENTS[getAntigravitySubclient()];
	const pinned = process.env.PI_AI_ANTIGRAVITY_VERSION;
	const wanted = pinned || lookup.current();
	let build = builds.find(candidate => candidate.version === wanted);
	if (!build) {
		build = pinned ? { version: pinned, cl: builds[0]!.cl } : builds[0]!;
		if (wanted && !unlistedWarned.has(wanted)) {
			unlistedWarned.add(wanted);
			logger.warn(
				pinned
					? `omp-antigravity: ${token}/${pinned} is not a captured build; PI_AI_ANTIGRAVITY_VERSION is sent with the cl of ${builds[0]!.version}`
					: `omp-antigravity: ${token}/${wanted} is not a captured build yet; ${build.version} is sent until an update lists it`,
			);
		}
	}
	const cl = process.env.PI_AI_ANTIGRAVITY_CL;
	return cl ? { version: build.version, cl } : build;
}

/** Resolve the selected subclient's latest release (skipped when PI_AI_ANTIGRAVITY_VERSION pins one). */
export function ensureAntigravityVersion(signal?: AbortSignal): Promise<void> {
	if (process.env.PI_AI_ANTIGRAVITY_VERSION) return Promise.resolve();
	return SUBCLIENTS[getAntigravitySubclient()].lookup.ensure(signal);
}

/** Drops every subclient's discovered version and back-off; tests only. */
export function resetAntigravityVersionForTest(): void {
	hubVersionLookup.resetForTest();
	cliVersionLookup.resetForTest();
}

const HUB_BUILDS: Partial<Record<NodeJS.Platform, { os: string; arch: string }>> = {
	darwin: { os: "darwin", arch: "arm64" },
	linux: { os: "linux", arch: "amd64" },
	win32: { os: "windows", arch: "amd64" },
};

/**
 * Native build the host would run for `subclient` (the hub ships one build per
 * OS). The CLI follows the running arch (`process.arch`, which under Rosetta is
 * `x64`, like the helper build it starts), in Go's spelling.
 */
export function getAntigravityPlatform(
	platform: NodeJS.Platform = process.platform,
	subclient: AntigravitySubclient = getAntigravitySubclient(),
	arch: string = process.arch,
): { os: string; arch: string } {
	if (subclient === "hub") return HUB_BUILDS[platform] ?? { os: "linux", arch: "amd64" };
	const goArch = arch === "arm64" ? "arm64" : "amd64";
	if (platform === "darwin") return { os: "darwin", arch: goArch };
	if (platform === "win32") return { os: "windows", arch: goArch };
	return { os: "linux", arch: goArch };
}

/** Antigravity `User-Agent` value; rebuilt when the discovered version changes. */
export function getAntigravityUserAgent(): string {
	const subclient = getAntigravitySubclient();
	const profile = SUBCLIENTS[subclient];
	const { version, cl } = getAntigravityBuild();
	const host = getAntigravityPlatform(process.platform, subclient);
	const os = process.env.PI_AI_ANTIGRAVITY_OS || host.os;
	const arch = process.env.PI_AI_ANTIGRAVITY_ARCH || host.arch;
	// The CLI's consumer sign-in reports `auth_method=consumer` (live capture); the hub's value is unverified.
	const authMethod = process.env.PI_AI_ANTIGRAVITY_AUTH_METHOD || (subclient === "cli" ? "consumer" : undefined);
	const purpose = process.env.PI_AI_ANTIGRAVITY_PURPOSE;
	const tail = `${authMethod ? `; auth_method=${authMethod}` : ""}${purpose ? `; purpose=${purpose}` : ""}`;
	return `${profile.token}/${version} (aidev_client; os_type=${os}; arch=${arch}; cl=${cl}${tail})`;
}

/**
 * Client headers for every Antigravity Cloud Code Assist request. The native
 * client is Go `net/http`, which adds `Accept-Encoding: gzip` itself (as the
 * helper does) and sends no `Accept`.
 */
export function getAntigravityHeaders(userAgent: string = getAntigravityUserAgent()): { "User-Agent": string } {
	return { "User-Agent": userAgent };
}

/**
 * Whether generate requests carry the per-request correlation headers
 * (`X-Aicode-Request-Id` / `-Prompt-Id` / `-Trajectory-Id`,
 * `x-cloudaicompanion-trace-id`): only the hub, whose header names come from
 * static analysis; the captured CLI sends none of them.
 */
export function sendsCorrelationHeaders(): boolean {
	return getAntigravitySubclient() === "hub";
}

/**
 * Envelope `userAgent` field: the captured CLI sends the bare product token
 * `antigravity`; the hub sends its full User-Agent value.
 */
export function getAntigravityEnvelopeUserAgent(): string {
	return getAntigravitySubclient() === "cli" ? "antigravity" : getAntigravityUserAgent();
}

/** `labels.trajectory_source` the captured CLI sends; the hub sends none (unverified). */
export function getAntigravityTrajectorySource(): string | undefined {
	return getAntigravitySubclient() === "cli" ? "CORTEX_TRAJECTORY_SOURCE_CLI" : undefined;
}

/** Fresh `x-cloudaicompanion-trace-id`: 32 lowercase hex chars, one per request. */
export function newAntigravityTraceId(): string {
	return crypto.randomUUID().replaceAll("-", "");
}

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
