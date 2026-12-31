/**
 * Every request to Google goes through the helper, a small Go program
 * (`helper/`) that sends it with Go's net/http client configured as Google's
 * agy CLI configures its own. The TLS handshake, ALPN, HTTP version, header
 * order, connection reuse and the proxy variables (`HTTPS_PROXY`,
 * `HTTP_PROXY`, `NO_PROXY`) are therefore Go's, as they are for agy. One
 * helper process serves the whole omp process. Without the helper a request
 * fails: it is never sent another way.
 *
 * Go adds `User-Agent: Go-http-client/1.1` (HTTP/2: `/2.0`) when a request
 * names none, and `Accept-Encoding: gzip` with transparent decompression, so
 * callers set neither unless agy sets its own.
 */
import type { Subprocess } from "bun";
import type { FetchImpl } from "@oh-my-pi/pi-utils";
import { resolveHelperPath } from "./helper-install";

/**
 * The agy client a request imitates: `api`, the client for Google's APIs
 * (token refresh, Cloud Code Assist; HTTP/1.1 only), or `updater`, Go's
 * default client (HTTP/2), which agy fetches its update manifest with and
 * golang.org/x/oauth2 sends the sign-in's code exchange with.
 */
export type GoogleClient = "api" | "updater";
export type GoogleRequestInit = RequestInit & { client?: GoogleClient };

/** Frame protocol version the helper announces; see `helper/main.go`. */
const PROTOCOL_VERSION = 1;
const FRAME_REQUEST = 1;
const FRAME_BODY = 2;
const FRAME_SEND = 3;
const FRAME_CANCEL = 4;
const FRAME_HEAD = 16;
const FRAME_DATA = 17;
const FRAME_END = 18;
const FRAME_ERROR = 19;
const FRAME_READY = 32;
/** Request bodies go out in frames of at most this size. */
const BODY_FRAME_BYTES = 4 << 20;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const EMPTY = new Uint8Array(0);

interface ResponseHead {
	status: number;
	statusText: string;
	headers: [string, string][];
	url: string;
}

interface Pending {
	method: string;
	resolve(response: Response): void;
	reject(reason: unknown): void;
	/** Set once the response head arrived; `body` is unset for a response without one. */
	responded: boolean;
	body?: ReadableStreamDefaultController<Uint8Array>;
	detach(): void;
}

function frame(kind: number, id: number, payload: Uint8Array = EMPTY): Uint8Array {
	const bytes = new Uint8Array(9 + payload.byteLength);
	const view = new DataView(bytes.buffer);
	view.setUint32(0, 5 + payload.byteLength);
	bytes[4] = kind;
	view.setUint32(5, id);
	bytes.set(payload, 9);
	return bytes;
}

/** One helper process and the requests in flight on it. */
export class HelperProcess {
	readonly ready: Promise<void>;
	readonly #process: Subprocess<"pipe", "pipe", "pipe">;
	readonly #pending = new Map<number, Pending>();
	readonly #settleReady: { resolve(): void; reject(reason: Error): void };
	#nextId = 1;
	#buffered: Uint8Array = EMPTY;
	#failure: Error | undefined;
	/** Startup plus requests in flight; omp's event loop stays open while this is above zero. */
	#holds = 0;
	#keepAlive: NodeJS.Timeout | undefined;

	/** Starts the helper at `path` with `env` (default: this process's environment). */
	constructor(path: string, env?: Record<string, string | undefined>) {
		this.#process = Bun.spawn([path], { stdin: "pipe", stdout: "pipe", stderr: "pipe", ...(env ? { env } : {}) });
		// The process and its pipes never keep omp running; a timer does, only
		// while the helper starts or answers a request.
		this.#process.unref();
		this.#hold();
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		promise.catch(() => {});
		void promise.then(
			() => this.#release(),
			() => this.#release(),
		);
		this.ready = promise;
		this.#settleReady = { resolve, reject };
		void this.#readFrames();
		void Promise.all([this.#process.exited, new Response(this.#process.stderr).text()]).then(([code, stderr]) => {
			const detail = stderr.trim();
			this.#fail(new Error(`the helper exited with code ${code}${detail ? `: ${detail}` : ""}`));
		});
	}

	/** Whether the process has exited or broke the protocol; a failed helper takes no requests. */
	get failed(): boolean {
		return this.#failure !== undefined;
	}

	/** Stops the helper; requests in flight fail. */
	close(): void {
		this.#fail(new Error("the helper was stopped"));
	}

	/** Sends one request; the promise settles like `fetch`'s, the body streams as it arrives. */
	async request(url: string, init: GoogleRequestInit = {}): Promise<Response> {
		const signal = init.signal ?? undefined;
		signal?.throwIfAborted();
		const body = init.body == null ? undefined : new Uint8Array(await new Response(init.body).arrayBuffer());
		signal?.throwIfAborted();
		if (this.#failure) throw this.#failure;
		const id = this.#nextId++;
		const method = (init.method ?? "GET").toUpperCase();
		const head = { method, url, headers: [...new Headers(init.headers)], client: init.client ?? "api" };
		const { promise, resolve, reject } = Promise.withResolvers<Response>();
		const onAbort = () => {
			const entry = this.#pending.get(id);
			if (!entry) return;
			this.#forget(id);
			this.#write(frame(FRAME_CANCEL, id));
			if (!entry.responded) entry.reject(signal!.reason);
			else entry.body?.error(signal!.reason);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		this.#hold();
		this.#pending.set(id, {
			method,
			resolve,
			reject,
			responded: false,
			detach: () => signal?.removeEventListener("abort", onAbort),
		});
		this.#write(frame(FRAME_REQUEST, id, new TextEncoder().encode(JSON.stringify(head))));
		for (let offset = 0; body && offset < body.byteLength; offset += BODY_FRAME_BYTES) {
			this.#write(frame(FRAME_BODY, id, body.subarray(offset, offset + BODY_FRAME_BYTES)));
		}
		this.#write(frame(FRAME_SEND, id));
		return promise;
	}

	#write(bytes: Uint8Array): void {
		if (this.#failure) return;
		try {
			this.#process.stdin.write(bytes);
			this.#process.stdin.flush();
		} catch (error) {
			this.#fail(new Error(`writing to the helper failed: ${error instanceof Error ? error.message : String(error)}`));
		}
	}

	async #readFrames(): Promise<void> {
		try {
			for await (const chunk of this.#process.stdout) this.#consume(chunk);
		} catch (error) {
			this.#fail(new Error(`reading from the helper failed: ${error instanceof Error ? error.message : String(error)}`));
		}
	}

	#consume(chunk: Uint8Array): void {
		let bytes = chunk;
		if (this.#buffered.byteLength > 0) {
			bytes = new Uint8Array(this.#buffered.byteLength + chunk.byteLength);
			bytes.set(this.#buffered);
			bytes.set(chunk, this.#buffered.byteLength);
		}
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		let offset = 0;
		while (bytes.byteLength - offset >= 9) {
			const length = view.getUint32(offset);
			if (bytes.byteLength - offset - 4 < length) break;
			this.#onFrame(bytes[offset + 4]!, view.getUint32(offset + 5), bytes.subarray(offset + 9, offset + 4 + length));
			offset += 4 + length;
		}
		this.#buffered = offset === bytes.byteLength ? EMPTY : bytes.slice(offset);
	}

	#onFrame(kind: number, id: number, payload: Uint8Array): void {
		if (kind === FRAME_READY) {
			const { protocol } = JSON.parse(new TextDecoder().decode(payload)) as { protocol: number };
			if (protocol === PROTOCOL_VERSION) this.#settleReady.resolve();
			else this.#fail(new Error(`the helper speaks protocol ${protocol}, this extension needs ${PROTOCOL_VERSION}`));
			return;
		}
		const entry = this.#pending.get(id);
		if (!entry) return;
		switch (kind) {
			case FRAME_HEAD: {
				const head = JSON.parse(new TextDecoder().decode(payload)) as ResponseHead;
				const init = { status: head.status, statusText: head.statusText, headers: head.headers };
				entry.responded = true;
				let response: Response;
				if (NULL_BODY_STATUSES.has(head.status) || entry.method === "HEAD") {
					response = new Response(null, init);
				} else {
					const stream = new ReadableStream<Uint8Array>({
						start: controller => {
							entry.body = controller;
						},
						cancel: () => {
							if (!this.#forget(id)) return;
							entry.detach();
							this.#write(frame(FRAME_CANCEL, id));
						},
					});
					response = new Response(stream, init);
				}
				Object.defineProperty(response, "url", { value: head.url });
				entry.resolve(response);
				return;
			}
			case FRAME_DATA:
				entry.body?.enqueue(payload.slice());
				return;
			case FRAME_END:
				this.#forget(id);
				entry.detach();
				entry.body?.close();
				return;
			case FRAME_ERROR: {
				this.#forget(id);
				entry.detach();
				const { message } = JSON.parse(new TextDecoder().decode(payload)) as { message: string };
				const error = new Error(message);
				if (entry.responded) entry.body?.error(error);
				else entry.reject(error);
				return;
			}
		}
	}

	#fail(error: Error): void {
		if (this.#failure) return;
		this.#failure = error;
		this.#settleReady.reject(error);
		this.#process.kill();
		for (const entry of this.#pending.values()) {
			entry.detach();
			if (entry.responded) entry.body?.error(error);
			else entry.reject(error);
		}
		this.#pending.clear();
		this.#holds = 0;
		clearInterval(this.#keepAlive);
	}

	/** Holds omp's event loop open while the helper is starting or answering. */
	#hold(): void {
		if (this.#holds++ === 0) this.#keepAlive = setInterval(() => {}, 1 << 30);
	}

	#release(): void {
		if (this.#holds > 0 && --this.#holds === 0) clearInterval(this.#keepAlive);
	}

	/** Drops a request from the in-flight set; `false` when it already left. */
	#forget(id: number): boolean {
		if (!this.#pending.delete(id)) return false;
		this.#release();
		return true;
	}
}

let shared: Promise<HelperProcess> | undefined;

/**
 * The helper's environment: this process's, with the proxy omp routes this provider through
 * (`PI_PROXY_GOOGLE_ANTIGRAVITY`, else `PI_PROXY`) as the proxy Go reads, so `NO_PROXY` still applies.
 */
export function googleHelperEnv(env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
	const proxy = env.PI_PROXY_GOOGLE_ANTIGRAVITY || env.PI_PROXY;
	if (!proxy) return env;
	return { ...env, https_proxy: undefined, http_proxy: undefined, HTTPS_PROXY: proxy, HTTP_PROXY: proxy };
}

async function startHelper(): Promise<HelperProcess> {
	const helper = new HelperProcess(await resolveHelperPath(), googleHelperEnv());
	await helper.ready;
	return helper;
}

/** The process-wide helper, started on first use and again after it exits. */
async function sharedHelper(): Promise<HelperProcess> {
	for (let attempt = 0; ; attempt++) {
		const current = (shared ??= startHelper());
		try {
			const helper = await current;
			if (!helper.failed || attempt > 0) return helper;
		} catch (error) {
			if (shared === current) shared = undefined;
			const reason = error instanceof Error ? error.message : String(error);
			throw new Error(`omp-antigravity: nothing was sent to Google because its network helper is unavailable: ${reason}`, {
				cause: error,
			});
		}
		if (shared === current) shared = undefined;
	}
}

let testFetch: FetchImpl | undefined;

/** Tests only: answers every request from `fetch` instead of the helper; `undefined` restores the helper. */
export function setGoogleFetchForTesting(fetch: FetchImpl | undefined): void {
	testFetch = fetch;
}

/** `fetch` for requests to Google, sent by the helper as agy's `init.client` (default `api`) would send them. */
export async function googleFetch(input: string | URL | Request, init?: GoogleRequestInit): Promise<Response> {
	if (testFetch) return testFetch(input, init);
	const helper = await sharedHelper();
	return helper.request(input instanceof Request ? input.url : String(input), init);
}
