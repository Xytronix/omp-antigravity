import { expect } from "bun:test";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Context, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getAntigravityUserAgent } from "../src/client-identity";
import { PROVIDER_API, PROVIDER_ID } from "../src/constants";
import { providerCooldowns } from "../src/cooldown";
import { type GoogleClient, type GoogleRequestInit, setGoogleFetchForTesting } from "../src/google-http";
import { helperAssetName } from "../src/helper-install";
import { type AntigravityModelConfig, STATIC_ROWS, type StaticModelRow } from "../src/models/catalog";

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
	process.env.PI_AI_ANTIGRAVITY_VERSION = "1.6.1";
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
	return hostModel(row);
}

export function hostModel(row: StaticModelRow | AntigravityModelConfig): Model<Api> {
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
	/** The Go client the helper would send the request with. */
	client: GoogleClient | undefined;
}

/** A Cloud Code Assist call carries exactly agy's captured header set: token, JSON content type, the CLI User-Agent. */
export function expectCapturedHeaders(call: Captured, token: string): void {
	expect([...call.headers]).toEqual([
		["authorization", `Bearer ${token}`],
		["content-type", "application/json"],
		["user-agent", getAntigravityUserAgent()],
	]);
}

/** Answers every request to Google from `respond`, in place of the helper, and records it; `fetch` is the recorder. */
export function recordGoogleRequests(respond: (index: number) => Response): { fetch: typeof fetch; calls: Captured[] } {
	const calls: Captured[] = [];
	const impl = async (input: string | URL | Request, init?: GoogleRequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		let body: unknown = init?.body;
		if (typeof body === "string") {
			try {
				body = JSON.parse(body);
			} catch {
				// Form bodies stay raw.
			}
		}
		calls.push({ url, headers: new Headers(init?.headers), body, client: init?.client });
		return respond(calls.length - 1);
	};
	const recorder = Object.assign(impl, { preconnect: fetch.preconnect }) as typeof fetch;
	setGoogleFetchForTesting(recorder);
	return { fetch: recorder, calls };
}

/**
 * A loopback HTTP server, plain or TLS, that records each raw request and
 * answers it with `respond`, leaving the connection open as Google's
 * endpoints do; `connections` counts the connections it accepted.
 */
export function rawHttpServer(
	respond: (request: string) => Uint8Array | string,
	options: { tls?: { cert: string; key: string } } = {},
): { base: string; port: number; requests: string[]; connections(): number; stop(): void } {
	const requests: string[] = [];
	const pending = new Map<object, Buffer>();
	let connections = 0;
	const server = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		...(options.tls ? { tls: options.tls } : {}),
		socket: {
			open() {
				connections++;
			},
			data(socket, data) {
				const received = Buffer.concat([pending.get(socket) ?? Buffer.alloc(0), data]);
				pending.set(socket, received);
				const headEnd = received.indexOf("\r\n\r\n");
				if (headEnd < 0) return;
				const length = Number(/\r\ncontent-length: *(\d+)/i.exec(received.toString("latin1", 0, headEnd))?.[1] ?? 0);
				if (received.length < headEnd + 4 + length) return;
				pending.delete(socket);
				const request = received.toString("latin1");
				requests.push(request);
				socket.write(respond(request));
			},
		},
	});
	const scheme = options.tls ? "https" : "http";
	return {
		base: `${scheme}://127.0.0.1:${server.port}`,
		port: server.port,
		requests,
		connections: () => connections,
		stop: () => server.stop(true),
	};
}

/**
 * A loopback proxy that records each request head it receives. A CONNECT is
 * tunneled to the loopback port `tunnelTo` names for the target and refused
 * with 403 when there is none, so nothing leaves the machine; any other
 * request is answered `proxied`.
 */
export async function connectProxy(
	tunnelTo: (target: string) => number | undefined = () => undefined,
): Promise<{ address: string; requests: string[]; stop(): void }> {
	const requests: string[] = [];
	const server = net.createServer(client => {
		let received = Buffer.alloc(0);
		const onData = (chunk: Buffer) => {
			received = Buffer.concat([received, chunk]);
			const headEnd = received.indexOf("\r\n\r\n");
			if (headEnd < 0) return;
			client.off("data", onData);
			const head = received.toString("latin1", 0, headEnd + 4);
			requests.push(head);
			if (!head.startsWith("CONNECT ")) {
				client.end("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 7\r\n\r\nproxied");
				return;
			}
			const port = tunnelTo(head.split(" ")[1] ?? "");
			if (port === undefined) {
				client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
				return;
			}
			const upstream = net.connect({ host: "127.0.0.1", port }, () => {
				client.write("HTTP/1.1 200 Connection established\r\n\r\n");
				upstream.pipe(client);
				client.pipe(upstream);
			});
			upstream.on("error", () => client.destroy());
			client.on("error", () => upstream.destroy());
		};
		client.on("data", onData);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as net.AddressInfo;
	return { address: `127.0.0.1:${port}`, requests, stop: () => server.close() };
}

/** Runs `run` with `vars` set (an `undefined` value removes the variable), then restores them. */
export async function withEnv<T>(vars: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
	const apply = (values: Record<string, string | undefined>) => {
		for (const [name, value] of Object.entries(values)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	};
	const saved = Object.fromEntries(Object.keys(vars).map(name => [name, process.env[name]]));
	apply(vars);
	try {
		return await run();
	} finally {
		apply(saved);
	}
}

/** A certificate and key for oauth2, www and daily-cloudcode-pa.googleapis.com, a self-signed root trusted only by helpers started with `helperEnv`. */
const GOOGLEAPIS_TEST_CERT = path.join(import.meta.dir, "fixtures/googleapis-test-cert.pem");
export const GOOGLEAPIS_TEST_TLS = {
	cert: fs.readFileSync(GOOGLEAPIS_TEST_CERT, "utf8"),
	key: fs.readFileSync(path.join(import.meta.dir, "fixtures/googleapis-test-key.pem"), "utf8"),
};

/**
 * The helper build the tests run: `OMP_ANTIGRAVITY_HELPER`, else this
 * platform's build in dist/helper from scripts/build-helper.sh.
 */
export function helperBinary(): string {
	const built = path.join(import.meta.dir, "..", "dist", "helper", helperAssetName() ?? "unsupported-platform");
	const binary = process.env.OMP_ANTIGRAVITY_HELPER || built;
	if (!fs.existsSync(binary)) throw new Error(`no helper at ${binary}: run scripts/build-helper.sh or set OMP_ANTIGRAVITY_HELPER`);
	return binary;
}

/** A helper environment with no proxy variables but `vars`, trusting only the test certificate (Go reads `SSL_CERT_FILE`). */
export function helperEnv(vars: Record<string, string> = {}): Record<string, string> {
	return { PATH: process.env.PATH ?? "", SSL_CERT_FILE: GOOGLEAPIS_TEST_CERT, ...vars };
}
