/**
 * Requests to Google leave through the helper exactly as Google's agy CLI
 * sends them. These tests run the real helper (scripts/build-helper.sh, or
 * OMP_ANTIGRAVITY_HELPER) against loopback servers that present a test
 * certificate for Google's hosts behind a loopback proxy, so nothing leaves
 * the machine.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAntigravityUserAgent } from "../src/client-identity";
import { googleFetch, HelperProcess, setGoogleFetchForTesting } from "../src/google-http";
import { installHelper } from "../src/helper-install";
import { refreshAntigravityToken, withUserinfoEmail } from "../src/oauth";
import { streamSimpleAntigravity } from "../src/transport/stream-simple";
import {
	antigravityModel,
	apiKey,
	connectProxy,
	context,
	GOOGLEAPIS_TEST_TLS,
	helperBinary,
	helperEnv,
	OK_CHUNK,
	rawHttpServer,
	useTempStateDir,
	withEnv,
} from "./helpers";
import golden from "./fixtures/agy-1.6.1-generate.json";

const started: HelperProcess[] = [];
beforeAll(() => {
	useTempStateDir();
});
afterEach(() => {
	setGoogleFetchForTesting(undefined);
	for (const helper of started.splice(0)) helper.close();
});

/** Starts a helper with `env` and sends the extension's requests to Google through it. */
async function useHelper(env: Record<string, string>): Promise<HelperProcess> {
	const helper = new HelperProcess(helperBinary(), helperEnv(env));
	started.push(helper);
	await helper.ready;
	setGoogleFetchForTesting((input, init) => helper.request(String(input), init));
	return helper;
}

const chunked = (text: string) => `${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n`;

describe("requests to Google", () => {
	it("sends the token refresh byte for byte as agy does, through HTTPS_PROXY, reusing one connection", async () => {
		const gzipped = Bun.gzipSync(JSON.stringify({ access_token: "new-access", expires_in: 3599 }));
		const reply = Buffer.concat([
			Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Encoding: gzip\r\nContent-Length: ${gzipped.length}\r\n\r\n`),
			gzipped,
		]);
		const server = rawHttpServer(() => reply, { tls: GOOGLEAPIS_TEST_TLS });
		const proxy = await connectProxy(target => (target === "oauth2.googleapis.com:443" ? server.port : undefined));
		try {
			await useHelper({ HTTPS_PROXY: `http://user:p%40ss@${proxy.address}` });
			for (let attempt = 0; attempt < 2; attempt++) {
				const refreshed = await refreshAntigravityToken({ access: "old", refresh: "1//0gAb-c_d.e~f+g h", expires: 0, projectId: "proj" } as never);
				expect(refreshed.access).toBe("new-access");
			}
		} finally {
			proxy.stop();
			server.stop();
		}
		expect(proxy.requests).toEqual([
			`CONNECT oauth2.googleapis.com:443 HTTP/1.1\r\nHost: oauth2.googleapis.com:443\r\nUser-Agent: Go-http-client/1.1\r\nProxy-Authorization: Basic ${btoa("user:p@ss")}\r\n\r\n`,
		]);
		expect(server.requests).toHaveLength(2);
		expect(server.connections()).toBe(1);
		const [head, body = ""] = server.requests[0]!.split("\r\n\r\n");
		expect(head).toBe(
			[
				"POST /token HTTP/1.1",
				"Host: oauth2.googleapis.com",
				"User-Agent: Go-http-client/1.1",
				`Content-Length: ${body.length}`,
				"Content-Type: application/x-www-form-urlencoded",
				"Accept-Encoding: gzip",
			].join("\r\n"),
		);
		const fields = body.split("&").map(field => field.split("="));
		expect(fields.map(([key]) => key)).toEqual(["client_id", "client_secret", "grant_type", "refresh_token"]);
		expect(fields[0]![1]).toEndWith(".apps.googleusercontent.com");
		expect(fields[1]![1]).toStartWith("GOCSPX-");
		// Go's query escaping: only A-Z a-z 0-9 - _ . ~ stay literal, a space is `+`.
		expect(fields.slice(2).map(field => field.join("="))).toEqual(["grant_type=refresh_token", "refresh_token=1%2F%2F0gAb-c_d.e~f%2Bg+h"]);
	});

	it("looks up the account email with agy's userinfo request", async () => {
		const userinfo = JSON.stringify({ id: "1", email: "a@example.test", verified_email: true });
		const server = rawHttpServer(
			() => `HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=UTF-8\r\nContent-Length: ${userinfo.length}\r\n\r\n${userinfo}`,
			{ tls: GOOGLEAPIS_TEST_TLS },
		);
		const proxy = await connectProxy(target => (target === "www.googleapis.com:443" ? server.port : undefined));
		try {
			await useHelper({ HTTPS_PROXY: `http://${proxy.address}` });
			const credentials = await withUserinfoEmail({ access: "tok", refresh: "r", expires: 1 }, undefined);
			expect(credentials.email).toBe("a@example.test");
		} finally {
			proxy.stop();
			server.stop();
		}
		expect(server.requests).toEqual([
			"GET /oauth2/v2/userinfo HTTP/1.1\r\nHost: www.googleapis.com\r\nUser-Agent: Go-http-client/1.1\r\nAuthorization: Bearer tok\r\nAccept-Encoding: gzip\r\n\r\n",
		]);
	});

	it("sends a chat request with agy's headers and streams its SSE response", async () => {
		const events = `data: ${JSON.stringify(OK_CHUNK)}\r\n\r\n`;
		const server = rawHttpServer(
			() => `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n${chunked(events)}0\r\n\r\n`,
			{ tls: GOOGLEAPIS_TEST_TLS },
		);
		const proxy = await connectProxy(target => (target === "daily-cloudcode-pa.googleapis.com:443" ? server.port : undefined));
		try {
			await useHelper({ HTTPS_PROXY: `http://${proxy.address}` });
			const result = await streamSimpleAntigravity(antigravityModel("gemini-3.1-pro"), context, { apiKey: apiKey(), reasoning: "low" as never }).result();
			expect(result.stopReason).toBe("stop");
			expect(result.content).toEqual([{ type: "text", text: "hello" }]);
		} finally {
			proxy.stop();
			server.stop();
		}
		const [head, body = ""] = server.requests[0]!.split("\r\n\r\n");
		expect(head).toBe(
			[
				"POST /v1internal:streamGenerateContent?alt=sse HTTP/1.1",
				"Host: daily-cloudcode-pa.googleapis.com",
				`User-Agent: ${getAntigravityUserAgent()}`,
				`Content-Length: ${Buffer.byteLength(body)}`,
				"Authorization: Bearer access-0",
				"Content-Type: application/json",
				"Accept-Encoding: gzip",
			].join("\r\n"),
		);
		expect(JSON.parse(body).project).toBe("project-0");
		// The header order agy 1.6.1's own generate request had on the wire.
		expect(head.split("\r\n").slice(1).map(line => line.slice(0, line.indexOf(":")))).toEqual(golden.firstTurn.headers);
	});

	it("stops a stream when its request is aborted, closing the connection", async () => {
		const closed = Promise.withResolvers<void>();
		const answered = new WeakSet<object>();
		const server = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			tls: GOOGLEAPIS_TEST_TLS,
			socket: {
				data(socket) {
					if (answered.has(socket)) return;
					answered.add(socket);
					socket.write(`HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n${chunked("data: first\n\n")}`);
				},
				close() {
					closed.resolve();
				},
			},
		});
		const proxy = await connectProxy(target => (target === "daily-cloudcode-pa.googleapis.com:443" ? server.port : undefined));
		try {
			await useHelper({ HTTPS_PROXY: `http://${proxy.address}` });
			const controller = new AbortController();
			const response = await googleFetch("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse", {
				method: "POST",
				body: "{}",
				signal: controller.signal,
			});
			const reader = response.body!.getReader();
			expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: first\n\n");
			controller.abort();
			await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
			await closed.promise;
		} finally {
			proxy.stop();
			server.stop(true);
		}
	});

	it("keeps omp's event loop open while the helper starts or an answer is outstanding, and only then", async () => {
		const arrived = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch() {
				arrived.resolve();
				await answer.promise;
				return new Response("late reply");
			},
		});
		// The helper process and its pipes are unref'd, so the only thing that
		// keeps a one-shot omp run alive meanwhile is the helper's own timer.
		vi.useFakeTimers();
		try {
			const helper = new HelperProcess(helperBinary(), helperEnv());
			started.push(helper);
			expect(vi.getTimerCount()).toBe(1);
			await helper.ready;
			expect(vi.getTimerCount()).toBe(0);
			const response = helper.request(`http://127.0.0.1:${server.port}/slow`);
			await arrived.promise;
			expect(vi.getTimerCount()).toBe(1);
			answer.resolve();
			expect(await (await response).text()).toBe("late reply");
			expect(vi.getTimerCount()).toBe(0);

			const abort = new AbortController();
			const aborted = helper.request(`http://127.0.0.1:${server.port}/slow`, { signal: abort.signal });
			expect(vi.getTimerCount()).toBe(1);
			abort.abort();
			await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
			expect(vi.getTimerCount()).toBe(0);

			const failed = helper.request(`http://127.0.0.1:${server.port}/slow`);
			helper.close();
			await expect(failed).rejects.toThrow("the helper was stopped");
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
			server.stop(true);
		}
	});
});

describe("proxy variables, as Go reads them", () => {
	it("sends http:// requests through HTTP_PROXY", async () => {
		const proxy = await connectProxy();
		try {
			await useHelper({ HTTP_PROXY: `http://${proxy.address}` });
			const response = await googleFetch("http://plain.example.test/path");
			expect(await response.text()).toBe("proxied");
		} finally {
			proxy.stop();
		}
		expect(proxy.requests).toEqual([
			"GET http://plain.example.test/path HTTP/1.1\r\nHost: plain.example.test\r\nUser-Agent: Go-http-client/1.1\r\nAccept-Encoding: gzip\r\n\r\n",
		]);
	});

	it("bypasses HTTPS_PROXY for NO_PROXY names and CIDR ranges", async () => {
		const proxy = await connectProxy();
		try {
			await useHelper({ HTTPS_PROXY: `http://${proxy.address}`, NO_PROXY: "bypass.invalid,0.0.0.0/8" });
			const attempt = (url: string) =>
				googleFetch(url).then(
					() => "answered",
					() => "failed",
				);
			// Both are dialed directly, which fails at once: the name does not resolve and nothing listens on port 1.
			expect(await attempt("https://api.bypass.invalid/")).toBe("failed");
			expect(await attempt("https://0.0.0.0:1/")).toBe("failed");
			expect(proxy.requests).toEqual([]);
			expect(await attempt("https://198.51.100.7:9/")).toBe("failed");
		} finally {
			proxy.stop();
		}
		expect(proxy.requests).toEqual([
			"CONNECT 198.51.100.7:9 HTTP/1.1\r\nHost: 198.51.100.7:9\r\nUser-Agent: Go-http-client/1.1\r\n\r\n",
		]);
	});
});

describe("without a verified helper", () => {
	it("sends nothing when the helper is missing", async () => {
		const server = rawHttpServer(() => "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
		try {
			const sent = withEnv({ OMP_ANTIGRAVITY_HELPER: path.join(os.tmpdir(), "omp-antigravity-no-helper") }, () =>
				googleFetch(`${server.base}/token`, { method: "POST", body: "x" }),
			);
			await expect(sent).rejects.toThrow("nothing was sent to Google because its network helper is unavailable: OMP_ANTIGRAVITY_HELPER names");
		} finally {
			server.stop();
		}
		expect(server.requests).toEqual([]);
	});

	it("installs a downloaded helper only when its SHA-256 matches the pinned one", async () => {
		const build = "a helper build";
		const server = rawHttpServer(() => `HTTP/1.1 200 OK\r\nContent-Length: ${build.length}\r\n\r\n${build}`);
		const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "omp-antigravity-helper-")), "0.1.5", "helper");
		const pinned = new Bun.CryptoHasher("sha256").update(build).digest("hex");
		try {
			await expect(installHelper(`${server.base}/helper`, "0".repeat(64), target)).rejects.toThrow("not the pinned");
			expect(fs.existsSync(target)).toBe(false);
			expect(await installHelper(`${server.base}/helper`, pinned, target)).toBe(target);
			expect(fs.readFileSync(target, "utf8")).toBe(build);
			if (process.platform !== "win32") expect(fs.statSync(target).mode & 0o111).not.toBe(0);
			fs.writeFileSync(target, "tampered");
			await installHelper(`${server.base}/helper`, pinned, target);
			expect(fs.readFileSync(target, "utf8")).toBe(build);
		} finally {
			server.stop();
		}
	});
});
