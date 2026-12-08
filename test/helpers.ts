import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Context, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { PROVIDER_API, PROVIDER_ID } from "../src/constants";
import { providerCooldowns } from "../src/cooldown";
import { STATIC_ROWS } from "../src/models/catalog";

export const BARE_429_BODY = JSON.stringify({
	error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" },
});
export const QUOTA_FAILURE_BODY = JSON.stringify({
	error: {
		code: 429,
		message: "Resource has been exhausted (e.g. check quota).",
		status: "RESOURCE_EXHAUSTED",
		details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaMetric: "m" }] }],
	},
});
export const QUOTA_RESET_BODY = JSON.stringify({
	error: {
		code: 429,
		message: "You have exhausted your capacity on this model. Your quota will reset after 3h0m0s.",
		status: "RESOURCE_EXHAUSTED",
	},
});

export function errorInfoBody(reason: string): string {
	return JSON.stringify({
		error: {
			code: 429,
			message: "Resource has been exhausted (e.g. check quota).",
			status: "RESOURCE_EXHAUSTED",
			details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "cloudcode-pa.googleapis.com" }],
		},
	});
}

/** A fresh state directory for the cooldown latch and wire state; returns it. */
export function useTempStateDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-antigravity-test-"));
	process.env.OMP_ANTIGRAVITY_STATE_DIR = dir;
	process.env.PI_AI_ANTIGRAVITY_VERSION = "1.5.26";
	return dir;
}

export function clearCooldown(dir: string): void {
	providerCooldowns.clear(PROVIDER_ID);
	fs.rmSync(path.join(dir, "cooldown.json"), { force: true });
}

/** A host-built model for a bundled row, as `registerProvider` would build it. */
export function antigravityModel(id: string): Model<Api> {
	const row = STATIC_ROWS.find(candidate => candidate.id === id);
	if (!row) throw new Error(`no static row ${id}`);
	return buildModel({
		id: row.id,
		name: row.name,
		api: PROVIDER_API as Api,
		provider: PROVIDER_ID,
		baseUrl: "https://daily-cloudcode-pa.googleapis.com",
		reasoning: row.reasoning,
		thinking: row.thinking,
		input: row.input,
		cost: row.cost,
		contextWindow: row.contextWindow,
		maxTokens: row.maxTokens,
	} as Parameters<typeof buildModel>[0]) as Model<Api>;
}

export function apiKey(index = 0, extra: Record<string, unknown> = {}): string {
	return JSON.stringify({
		token: `access-${index}`,
		projectId: `project-${index}`,
		email: `account-${index}@example.test`,
		expiresAt: Date.now() + 3_600_000,
		...extra,
	});
}

export const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };

export function sseResponse(chunks: unknown[]): Response {
	const body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

export const OK_CHUNK = {
	response: {
		candidates: [{ content: { role: "model", parts: [{ text: "hello" }] }, finishReason: "STOP" }],
		usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
		responseId: "resp-1",
	},
};

export interface Captured {
	url: string;
	headers: Headers;
	body: unknown;
}

/** A fetch that records every request and answers from `respond`. */
export function recordingFetch(respond: (index: number) => Response): { fetch: typeof fetch; calls: Captured[] } {
	const calls: Captured[] = [];
	const impl = async (input: string | URL | Request, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		let body: unknown = init?.body;
		if (typeof body === "string") {
			try {
				body = JSON.parse(body);
			} catch {
				// Form bodies stay raw.
			}
		}
		calls.push({ url, headers: new Headers(init?.headers), body });
		return respond(calls.length - 1);
	};
	return { fetch: Object.assign(impl, { preconnect: fetch.preconnect }) as typeof fetch, calls };
}
