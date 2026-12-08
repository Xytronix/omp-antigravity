/**
 * The host's catalog refresh runs the provider's model discovery with the
 * stored credential and must never mint a token. omp 19.4.9 peeks the key
 * without the provider's `getApiKey`, so discovery gets the bare stored access
 * token: one inside the host's on-use refresh window arrives as stored, an
 * expired one does not arrive at all, and neither sends a request.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, unregisterCustomApis } from "@oh-my-pi/pi-ai";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { PROVIDER_ID } from "../src/constants";
import { setGoogleFetchForTesting } from "../src/google-http";
import { registerAntigravityProvider } from "../src/provider";
import { clearCooldown, recordGoogleRequests, useTempStateDir } from "./helpers";

const SOURCE = "host-discovery-test";

describe("host catalog refresh", () => {
	let stateDir = "";
	let tempDir = "";
	let storage: AuthStorage | undefined;
	let registry: ModelRegistry | undefined;

	beforeAll(() => {
		stateDir = useTempStateDir();
	});
	afterEach(() => {
		registry?.unregisterProvider(PROVIDER_ID);
		registry = undefined;
		unregisterCustomApis(SOURCE);
		storage?.close();
		storage = undefined;
		vi.restoreAllMocks();
		setGoogleFetchForTesting(undefined);
		clearCooldown(stateDir);
		if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
	});

	/**
	 * One online catalog refresh with a single stored account whose token
	 * expires in `msLeft`. Every request to Google, a token refresh included,
	 * and every host fetch is recorded and never sent.
	 */
	async function refreshCatalog(msLeft: number) {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-antigravity-discovery-"));
		storage = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(tempDir, "auth.db")), {
			usageProviderResolver: () => undefined,
		});
		await storage.credentials.set(PROVIDER_ID, [
			{
				type: "oauth",
				access: "stored-access",
				refresh: "stored-refresh",
				expires: Date.now() + msLeft,
				projectId: "project-0",
				email: "account-0@example.test",
			},
		]);
		const { fetch, calls } = recordGoogleRequests(() => Response.json({ models: {} }));
		vi.spyOn(globalThis, "fetch").mockImplementation(fetch);
		const host = new ModelRegistry(storage, path.join(tempDir, "models.yml"), { cacheDbPath: path.join(tempDir, "models.db") });
		registry = host;
		const keys: (string | undefined)[] = [];
		registerAntigravityProvider({
			logger: { warn() {} },
			on() {},
			registerProvider: (name: string, config: Parameters<ExtensionAPI["registerProvider"]>[1]) =>
				host.registerProvider(
					name,
					{
						...config,
						fetchDynamicModels: apiKey => {
							keys.push(apiKey);
							return config.fetchDynamicModels!(apiKey);
						},
					},
					SOURCE,
				),
		} as unknown as ExtensionAPI);
		await host.refresh("online");
		return {
			calls,
			keys,
			state: host.getProviderDiscoveryState(PROVIDER_ID),
			models: host.getAll().filter(model => model.provider === PROVIDER_ID),
		};
	}

	it("hands discovery a token inside the on-use refresh window as stored and keeps the bundled roster quietly", async () => {
		const { calls, keys, state, models } = await refreshCatalog(30_000);
		expect(keys).toEqual(["stored-access"]);
		expect(calls).toEqual([]);
		expect(state?.error).toBeUndefined();
		expect(models.length).toBeGreaterThan(0);
	});

	it("skips discovery with an expired token instead of refreshing it", async () => {
		const { calls, keys } = await refreshCatalog(-60_000);
		expect(keys).toEqual([undefined]);
		expect(calls).toEqual([]);
	});
});
