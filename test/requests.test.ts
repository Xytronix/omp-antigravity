/**
 * Shared state across omp processes, the identity a host reports, and which
 * requests images, usage probes and sign-in send.
 */
import { afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { logger } from "@oh-my-pi/pi-utils";
import {
	getAntigravityCliManifestKey,
	getAntigravityPlatform,
	ensureAntigravityVersion,
	getAntigravityUserAgent,
	resetAntigravityVersionForTest,
} from "../src/client-identity";
import { PROVIDER_ID } from "../src/constants";
import { providerCooldowns } from "../src/cooldown";
import { setGoogleFetchForTesting } from "../src/google-http";
import { helperAssetName } from "../src/helper-install";
import { generateAntigravityImage } from "../src/images";
import { accountProfiles, recordDiscovery, resetWireStateForTest } from "../src/models/wire-state";
import { discoverProject } from "../src/oauth";
import { updateStateFile, writeStateFile } from "../src/state";
import { fetchAntigravityUsage } from "../src/usage";
import {
	antigravityModel,
	apiKey,
	BARE_429_BODY,
	clearCooldown,
	expectCapturedHeaders,
	QUOTA_RESET_BODY,
	recordGoogleRequests,
	sseResponse,
	useTempStateDir,
	withEnv,
} from "./helpers";

let stateDir = "";
beforeAll(() => {
	stateDir = useTempStateDir();
});
afterEach(() => {
	clearCooldown(stateDir);
	setGoogleFetchForTesting(undefined);
	resetAntigravityVersionForTest();
});

const hostFetch = () => Promise.reject(new Error("the host's fetch was used"));
const pathOf = (url: string) => new URL(url).pathname;

describe("models.json shared by several omp processes", () => {
	it("keeps another process's account when a stale snapshot records its own", () => {
		resetWireStateForTest();
		fs.rmSync(path.join(stateDir, "models.json"), { force: true });
		// This process reads the file before the other one writes it.
		expect(accountProfiles("a@example.test")).toBeUndefined();
		// Another process, from its own snapshot, records account b.
		writeStateFile("models.json", { routing: {}, profiles: {}, accounts: { "b@example.test": { "m-b": { modelEnum: "B" } } } });
		recordDiscovery("a@example.test", {}, { "m-a": { modelEnum: "A" } });

		const stored = JSON.parse(fs.readFileSync(path.join(stateDir, "models.json"), "utf8"));
		expect(Object.keys(stored.accounts).sort()).toEqual(["a@example.test", "b@example.test"]);
		expect(accountProfiles("b@example.test")).toEqual({ "m-b": { modelEnum: "B" } });
		// A fresh process sees both.
		resetWireStateForTest();
		expect(accountProfiles("a@example.test")).toEqual({ "m-a": { modelEnum: "A" } });
		expect(accountProfiles("b@example.test")).toEqual({ "m-b": { modelEnum: "B" } });
	});

	it("breaks a lock left behind by a process that died, and waits out a live one", () => {
		const lock = path.join(stateDir, "probe.json.lock");
		fs.writeFileSync(lock, "");
		const old = new Date(Date.now() - 60_000);
		fs.utimesSync(lock, old, old);
		expect(updateStateFile("probe.json", () => ({ n: 1 }))).toEqual({ n: 1 });
		expect(fs.existsSync(lock)).toBe(false);

		fs.writeFileSync(lock, "");
		expect(() => updateStateFile("probe.json", () => ({ n: 2 }))).toThrow("lock busy");
		fs.rmSync(lock);
		expect(JSON.parse(fs.readFileSync(path.join(stateDir, "probe.json"), "utf8"))).toEqual({ n: 1 });
	});
});

describe("platform identity", () => {
	// helper target -> the agy build of the same platform (manifest key, UA os_type/arch).
	const TABLE: [NodeJS.Platform, string, string][] = [
		["darwin", "arm64", "darwin_arm64"],
		["darwin", "x64", "darwin_amd64"],
		["linux", "arm64", "linux_arm64"],
		["linux", "x64", "linux_amd64"],
		["win32", "arm64", "windows_arm64"],
		["win32", "x64", "windows_amd64"],
	];

	it.each(TABLE)("%s/%s: the UA, the manifest key and the helper asset name agree", (platform, arch, key) => {
		const build = getAntigravityPlatform(platform, arch);
		expect(`${build.os}_${build.arch}`).toBe(key);
		expect(getAntigravityCliManifestKey(platform, arch, false)).toBe(key);
		const asset = helperAssetName(platform, arch);
		expect(asset).toBe(`omp-antigravity-helper-${build.os}-${arch}${build.os === "windows" ? ".exe" : ""}`);

		const saved = { platform: process.platform, arch: process.arch };
		Object.defineProperty(process, "platform", { value: platform, configurable: true });
		Object.defineProperty(process, "arch", { value: arch, configurable: true });
		try {
			expect(getAntigravityUserAgent()).toContain(`; os_type=${build.os}; arch=${build.arch}; `);
		} finally {
			Object.defineProperty(process, "platform", { value: saved.platform, configurable: true });
			Object.defineProperty(process, "arch", { value: saved.arch, configurable: true });
		}
	});
});

const IMAGE_CHUNK = {
	response: {
		candidates: [{ content: { role: "model", parts: [{ inlineData: { data: "aW1n", mimeType: "image/png" } }] }, finishReason: "STOP" }],
		usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
	},
};
const ROSTER = { models: {}, imageGenerationModelIds: ["gemini-3.1-flash-image"] };

describe("image requests", () => {
	const generate = (model: Model<Api>) => generateAntigravityImage(model, { prompt: "a cat" }, { apiKey: apiKey() });

	it("send only the image request, for the SKU the stored roster names", async () => {
		const { calls } = recordGoogleRequests(() => sseResponse([IMAGE_CHUNK]));
		const result = await generate(antigravityModel("gemini-3-pro-image"));
		expect(result.images).toHaveLength(1);
		expect(calls.map(call => pathOf(call.url))).toEqual(["/v1internal:streamGenerateContent"]);
		expect((calls[0]!.body as { model: string }).model).toBe("gemini-3-pro-image");
		expectCapturedHeaders(calls[0]!, "access-0");
	});

	it("fetch the roster and retry its image SKU once the stored one 404s", async () => {
		const responses = [new Response("{}", { status: 404 }), Response.json(ROSTER), sseResponse([IMAGE_CHUNK])];
		const { calls } = recordGoogleRequests(index => responses[index]!);
		await generate(antigravityModel("gemini-3-pro-image"));
		expect(calls.map(call => pathOf(call.url))).toEqual([
			"/v1internal:streamGenerateContent",
			"/v1internal:fetchAvailableModels",
			"/v1internal:streamGenerateContent",
		]);
		expect((calls[2]!.body as { model: string }).model).toBe("gemini-3.1-flash-image");
	});

	it("ask a configured host for its image SKU first", async () => {
		const responses = [Response.json(ROSTER), sseResponse([IMAGE_CHUNK])];
		const { calls } = recordGoogleRequests(index => responses[index]!);
		await generate({ ...antigravityModel("gemini-3-pro-image"), baseUrl: "https://proxy.example.test/" });
		expect(calls.map(call => call.url)).toEqual([
			"https://proxy.example.test/v1internal:fetchAvailableModels",
			"https://proxy.example.test/v1internal:streamGenerateContent?alt=sse",
		]);
		expect((calls[1]!.body as { model: string }).model).toBe("gemini-3.1-flash-image");
	});
});

const SUMMARY = { groups: [{ displayName: "Gemini", buckets: [{ bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.5 }] }] };
const probe = (account: string) =>
	fetchAntigravityUsage(
		{ provider: PROVIDER_ID, credential: { type: "oauth", accessToken: `tok-${account}`, projectId: `proj-${account}` } } as never,
		{ fetch: hostFetch } as never,
	);

describe("usage probes", () => {
	it("stop one account's probe at a refused summary without pausing the others", async () => {
		for (const status of [401, 403]) {
			const { calls } = recordGoogleRequests(index =>
				index === 0 ? Response.json({ error: { code: status, message: "no" } }, { status }) : Response.json(SUMMARY),
			);
			expect(await probe("a")).toBeNull();
			expect(calls).toHaveLength(1);
			expect(providerCooldowns.isCooling(PROVIDER_ID)).toBe(false);
			expect((await probe("b"))?.limits).toHaveLength(1);
			expect(calls.map(call => call.headers.get("Authorization"))).toEqual(["Bearer tok-a", "Bearer tok-b"]);
		}
	});

	it("stop at a quota 429 for that account alone", async () => {
		const { calls } = recordGoogleRequests(() => new Response(QUOTA_RESET_BODY, { status: 429 }));
		expect(await probe("a")).toBeNull();
		expect(calls).toHaveLength(1);
		expect(providerCooldowns.isCooling(PROVIDER_ID)).toBe(false);
	});

	it("pause the provider after an unattributed 429, as chat does", async () => {
		const { calls } = recordGoogleRequests(() => new Response(BARE_429_BODY, { status: 429 }));
		expect(await probe("a")).toBeNull();
		expect(calls).toHaveLength(1);
		expect(providerCooldowns.isCooling(PROVIDER_ID)).toBe(true);
	});

	it("fall back to the model list only where the summary endpoint does not exist", async () => {
		const responses = [new Response("", { status: 404 }), Response.json({ models: {} })];
		const { calls } = recordGoogleRequests(index => responses[index]!);
		await probe("a");
		expect(calls.map(call => pathOf(call.url))).toEqual([
			"/v1internal:retrieveUserQuotaSummary",
			"/v1internal:fetchAvailableModels",
		]);
	});
});

describe("client version in a fresh process", () => {
	const MANIFEST = { version: "1.6.0", url: "https://example.test/agy", sha512: "x" };
	const fresh = <T>(run: () => Promise<T>) => withEnv({ PI_AI_ANTIGRAVITY_VERSION: undefined }, run);

	it("is resolved before the first usage probe", async () => {
		const { calls } = recordGoogleRequests(index => (index === 0 ? Response.json(MANIFEST) : Response.json(SUMMARY)));
		await fresh(() => probe("a"));
		expect(calls[0]!.url).toContain("auto-updater");
		expect(pathOf(calls[1]!.url)).toBe("/v1internal:retrieveUserQuotaSummary");
		expect(calls[1]!.headers.get("User-Agent")).toStartWith("antigravity/cli/1.6.0 ");
	});

	it("is resolved before sign-in's first control-plane call", async () => {
		const { calls } = recordGoogleRequests(index =>
			index === 0
				? Response.json(MANIFEST)
				: Response.json({ currentTier: { id: "free-tier" }, cloudaicompanionProject: "proj-9" }),
		);
		await fresh(() => discoverProject("token"));
		expect(calls[0]!.url).toContain("auto-updater");
		expect(calls.length).toBeGreaterThan(1);
		for (const call of calls.slice(1)) expect(call.headers.get("User-Agent")).toStartWith("antigravity/cli/1.6.0 ");
	});
});

describe("captured builds", () => {
	/** The User-Agent once the update manifest reported `latest`, with `env` applied. */
	async function userAgentAfter(latest: string, env: Record<string, string | undefined> = {}): Promise<string> {
		recordGoogleRequests(() => Response.json({ version: latest, url: "https://example.test/agy", sha512: "x" }));
		return withEnv({ PI_AI_ANTIGRAVITY_VERSION: undefined, PI_AI_ANTIGRAVITY_CL: undefined, ...env }, async () => {
			await ensureAntigravityVersion();
			return getAntigravityUserAgent();
		});
	}

	it("adopt the manifest's release with its own cl when it is a captured build", async () => {
		expect(await userAgentAfter("1.6.0")).toMatch(/^antigravity\/cli\/1\.6\.0 \(.*; cl=1046865824;/);
	});

	it("send the newest captured build, logged once, while the manifest names a release without one", async () => {
		const warn = spyOn(logger, "warn");
		try {
			expect(await userAgentAfter("1.7.0")).toMatch(/^antigravity\/cli\/1\.6\.1 \(.*; cl=1048171266;/);
			expect(await userAgentAfter("1.7.0")).toMatch(/^antigravity\/cli\/1\.6\.1 /);
			expect(warn.mock.calls.filter(([message]) => String(message).includes("antigravity/cli/1.7.0"))).toHaveLength(1);
		} finally {
			warn.mockRestore();
		}
	});

	it("take the cl of a pinned PI_AI_ANTIGRAVITY_VERSION from the table, PI_AI_ANTIGRAVITY_CL replacing it", async () => {
		const pinned = { PI_AI_ANTIGRAVITY_VERSION: "1.5.26" };
		expect(await userAgentAfter("1.6.1", pinned)).toMatch(/^antigravity\/cli\/1\.5\.26 \(.*; cl=1038183979;/);
		expect(await userAgentAfter("1.6.1", { ...pinned, PI_AI_ANTIGRAVITY_CL: "42" })).toMatch(/^antigravity\/cli\/1\.5\.26 \(.*; cl=42;/);
	});
});
