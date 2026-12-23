import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { logger } from "@oh-my-pi/pi-utils";
import { PROVIDER_API, PROVIDER_ID } from "../src/constants";
import { ProviderCooldowns } from "../src/cooldown";
import { parseAntigravityCredentials } from "../src/credentials";
import { buildDiscoveredRoster, fetchAntigravityModels, parseAntigravityDiscoveryResponse } from "../src/models/discovery";
import { resetWireStateForTest } from "../src/models/wire-state";
import { setGoogleFetchForTesting } from "../src/google-http";
import { hostBelowFloor, missingHostExports } from "../src/host-compat";
import { buildImageRequest } from "../src/images";
import { antigravityApiKey, discoverProject, loginAntigravity, refreshAntigravityToken, refreshNotNeeded } from "../src/oauth";
import { FINGERPRINT_PATTERNS, scrubDescriptions, scrubPromptText, scrubSystemBlock } from "../src/prompt-hygiene";
import { moveSystemContext } from "../src/system-context";
import { streamSimpleAntigravity } from "../src/transport/stream-simple";
import { fetchAntigravityUsage } from "../src/usage";
import {
	antigravityModel,
	apiKey,
	clearCooldown,
	context,
	expectCapturedHeaders,
	hostModel,
	OK_CHUNK,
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
	vi.restoreAllMocks();
	delete process.env.OMP_ANTIGRAVITY_COOLDOWN_MINUTES;
});

const hasFingerprint = (text: string) => FINGERPRINT_PATTERNS.some(pattern => pattern.test(text));
/** Every string in a request body that still carries a fingerprint. */
const fingerprintedStrings = (value: unknown): string[] =>
	typeof value === "string"
		? hasFingerprint(value)
			? [value]
			: []
		: value && typeof value === "object"
			? Object.values(value).flatMap(fingerprintedStrings)
			: [];
/** omp's own fetch, which the host hands every provider; requests to Google must never go through it. */
const hostFetch = () => Promise.reject(new Error("the host's fetch was used"));

describe("prompt hygiene", () => {
	const variants = [
		"RFC 2119: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.",
		"rfc 2119: must, required, should, recommended, may, optional.",
		"RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL. `NEVER` = `MUST NOT`.",
		"RFC 2119 applies to MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL. `NEVER` and `AVOID` are aliases.",
		"Normative modals: MUST, NEVER, SHOULD, MAY. The RFC 2119 word IS the instruction.",
		"Use the words MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, and OPTIONAL as in RFC-2119.",
		"Read xd://<tool> for full docs + JSON schema before first use.",
		"read XD://bash for full docs + json schema before first use",
	];
	for (const variant of variants) {
		it(`rewrites ${JSON.stringify(variant.slice(0, 40))}`, () => {
			const scrubbed = scrubPromptText(`Intro.\n${variant}\nOutro.`);
			expect(hasFingerprint(scrubbed)).toBe(false);
			expect(scrubbed.startsWith("Intro.\n")).toBe(true);
			expect(scrubbed.endsWith("\nOutro.")).toBe(true);
		});
	}

	it("uses the neutral wording for the cited keyword line and the compression prompt", () => {
		expect(scrubPromptText("RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL. `NEVER` = `MUST NOT`.")).toBe(
			"Requirement words: MUST/REQUIRED = mandatory; SHOULD/RECOMMENDED = default unless there is a reason; MAY/OPTIONAL = allowed. `NEVER` = `MUST NOT`.",
		);
		expect(scrubPromptText("The RFC 2119 word IS the instruction.")).toBe("The requirement word IS the instruction.");
		expect(scrubPromptText("Tools: Read xd://<tool> for full docs + JSON schema before first use. Then act.")).toBe(
			"Tools: Consult the tool documentation and JSON schema before first use. Then act.",
		);
	});

	it("strips omp's identity sentence without adding another identity", async () => {
		const prompt = "You are omp's trusted coding assistant.\n\n# Engineering\nUse `omp://` URLs and `omp login`.";
		expect(scrubSystemBlock(prompt)).toBe("# Engineering\nUse `omp://` URLs and `omp login`.");
		expect(scrubSystemBlock("Intro. You are omp commit workflow's conventional commit expert. Outro.")).toBe("Intro.  Outro.");
		const { calls } = recordGoogleRequests(() => sseResponse([OK_CHUNK]));
		await streamSimpleAntigravity(
			antigravityModel("gemini-3.1-pro"),
			{ systemPrompt: [prompt, "Project rules: keep tests green."], messages: context.messages },
			{ apiKey: apiKey(), reasoning: "low" as never },
		).result();
		const body = calls[0]!.body as Record<string, any>;
		expect(body.request.systemInstruction).toBeUndefined();
		const system = body.request.contents[0].parts[0].text as string;
		expect(system).toBe(
			"<system-context>\n# Engineering\nUse `omp://` URLs and `omp login`.\n\nProject rules: keep tests green.\n</system-context>",
		);
		expect(system).not.toMatch(/You are /);
		expect(system).not.toMatch(/antigravity|\bagy\b/i);
	});

	it("removes the fingerprint from tool output sent to Google without touching tool calls or the stored history", async () => {
		const fingerprint = "RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.";
		const messages = [
			{ role: "user", content: "read the spec", timestamp: 1 },
			{
				role: "assistant",
				api: "google-antigravity-ext",
				provider: PROVIDER_ID,
				model: "gemini-3.1-pro",
				content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: fingerprint } }],
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 2,
			},
			{ role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: `Intro\n${fingerprint}\nOutro` }], isError: false, timestamp: 3 },
		] as never;
		const stored = structuredClone(messages);
		const { calls } = recordGoogleRequests(() => sseResponse([OK_CHUNK]));
		await streamSimpleAntigravity(
			antigravityModel("gemini-3.1-pro"),
			{ messages, tools: [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } as never }] },
			{ apiKey: apiKey(), reasoning: "low" as never },
		).result();
		const parts = (calls[0]!.body as Record<string, any>).request.contents.flatMap((content: { parts: unknown[] }) => content.parts);
		const call = parts.find((part: { functionCall?: unknown }) => part.functionCall);
		const response = parts.find((part: { functionResponse?: unknown }) => part.functionResponse);
		expect(call.functionCall).toMatchObject({ name: "read", args: { path: fingerprint } });
		expect(hasFingerprint(JSON.stringify(response))).toBe(false);
		expect(JSON.stringify(response)).toContain("Outro");
		expect(messages).toEqual(stored);
	});

	it("scrubs nested tool and parameter descriptions", () => {
		const tool = { description: "RFC 2119: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.", parameters: { properties: { a: { description: "per RFC 2119" } } } };
		expect(hasFingerprint(JSON.stringify(scrubDescriptions(tool)))).toBe(false);
	});

	it("sends no fingerprint anywhere but the signed parts and tool-call arguments, which go out as they are", async () => {
		const cited = "RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.";
		const toolDocs = "Read xd://bash for full docs + JSON schema before first use.";
		const identity = "You are omp's trusted coding assistant.";
		const signedText = `Signed reply. ${cited}`;
		const signedThinking = `Signed thought. ${toolDocs}`;
		const callPath = `spec ${cited}`;
		const signature = Buffer.from("signature").toString("base64");
		const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		const systemPrompt = [`${identity}\n${cited}`, `Project rules. ${toolDocs} You are omp commit workflow's expert.`];
		const messages = [
			{ role: "user", content: `First ask. ${cited}`, timestamp: 1 },
			{
				role: "assistant",
				api: PROVIDER_API,
				provider: PROVIDER_ID,
				model: "gemini-3.1-pro",
				content: [
					{ type: "thinking", thinking: signedThinking, thinkingSignature: signature },
					{ type: "text", text: signedText, textSignature: signature },
					{ type: "text", text: `Unsigned reply. ${toolDocs}` },
					{ type: "toolCall", id: "call-1", name: "read", arguments: { path: callPath } },
				],
				usage,
				stopReason: "toolUse",
				timestamp: 2,
			},
			{ role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: `Tool output. ${cited}` }], isError: false, timestamp: 3 },
			{ role: "user", content: [{ type: "text", text: `Second ask. ${toolDocs} per RFC-2119` }], timestamp: 4 },
		] as never;
		const tools = [
			{
				name: "read",
				description: `Read a file. ${cited}`,
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: toolDocs },
						options: { type: "object", properties: { mode: { type: "string", description: "Mode, per RFC 2119." } } },
					},
				} as never,
			},
		];
		const { calls } = recordGoogleRequests(() => sseResponse([OK_CHUNK]));
		const model = antigravityModel("gemini-3.1-pro");
		await streamSimpleAntigravity(model, { systemPrompt, messages, tools }, { apiKey: apiKey(), reasoning: "low" as never, toolChoice: "required" as never }).result();
		// Without a user turn the system prompt stays the system instruction, scrubbed the same way.
		await streamSimpleAntigravity(model, { systemPrompt, messages: [] }, { apiKey: apiKey(), reasoning: "low" as never }).result();
		const [chat, fallback] = calls.map(call => call.body as Record<string, any>);
		expect(fingerprintedStrings(chat).sort()).toEqual([callPath, signedText, signedThinking].sort());
		expect(fallback!.request.systemInstruction.parts.length).toBe(2);
		expect(fingerprintedStrings(fallback)).toEqual([]);
		expect(fingerprintedStrings(buildImageRequest({ prompt: `A cat. ${cited} ${toolDocs}` }, "gemini-3.1-flash-image", "p"))).toEqual([]);
	});
});

describe("request shape", () => {
	it("builds the Antigravity envelope, headers, and Claude request", async () => {
		const { calls } = recordGoogleRequests(() => sseResponse([OK_CHUNK]));
		const result = await streamSimpleAntigravity(
			antigravityModel("claude-sonnet-4-6"),
			{ ...context, tools: [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } as never }] },
			{ apiKey: apiKey(), fetch: hostFetch, sessionId: "session-1", providerSessionState: new Map() },
		).result();
		expect(result.stopReason).toBe("stop");
		const call = calls[0]!;
		const body = call.body as Record<string, any>;
		expect(call.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
		// The captured agy header set, on Claude as on Gemini; Go adds Accept-Encoding.
		expect([...call.headers.keys()].sort()).toEqual(["authorization", "content-type", "user-agent"]);
		expect(call.headers.get("user-agent")).toMatch(
			/^antigravity\/cli\/1\.6\.1 \(aidev_client; os_type=\w+; arch=\w+; cl=1048171266; auth_method=consumer\)$/,
		);
		expect(Object.keys(body).sort()).toEqual(["model", "project", "request", "requestId", "userAgent"]);
		expect(body.userAgent).toBe("antigravity");
		expect(body.request.labels.trajectory_source).toBe("CORTEX_TRAJECTORY_SOURCE_CLI");
		expect(body.project).toBe("project-0");
		expect(body.model).toBe("claude-sonnet-4-6");
		expect(body.requestId).toMatch(/^agent\/[0-9a-f-]{36}\/\d+\/[0-9a-f-]{36}\/1$/);
		expect(body.request.sessionId).toMatch(/^-\d+$/);
		expect(Object.keys(body.request.labels)).toEqual([
			"cascade_id",
			"last_step_index",
			"request_id",
			"root_cascade_id",
			"trajectory_id",
			"trajectory_source",
			"used_claude",
			"used_claude_conservative",
			"used_non_gemini_model",
		]);
		expect(body.request.labels.used_claude).toBe("true");
		expect(body.request.toolConfig).toBeUndefined();
		expect(body.request.tools[0].functionDeclarations[0].parameters).toBeDefined();
		expect(body.request.systemInstruction).toBeUndefined();
	});

	it("labels the conversation with every model it used, not only the serving one", async () => {
		const claudeTurn = {
			role: "assistant",
			api: "google-antigravity-ext",
			provider: PROVIDER_ID,
			model: "claude-sonnet-4-6",
			content: [{ type: "text", text: "Sure." }],
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: 2,
		};
		const send = async (messages: unknown[]) => {
			const { calls } = recordGoogleRequests(() => sseResponse([OK_CHUNK]));
			await streamSimpleAntigravity(antigravityModel("gemini-3.1-pro"), { messages: messages as never }, { apiKey: apiKey(), reasoning: "low" as never }).result();
			return (calls[0]!.body as Record<string, any>).request.labels;
		};
		const geminiOnly = await send([{ role: "user", content: "hi", timestamp: 1 }]);
		expect([geminiOnly.used_claude, geminiOnly.used_claude_conservative, geminiOnly.used_non_gemini_model]).toEqual(["false", "false", "false"]);
		const afterClaude = await send([{ role: "user", content: "hi", timestamp: 1 }, claudeTurn, { role: "user", content: "and now?", timestamp: 3 }]);
		expect([afterClaude.used_claude, afterClaude.used_claude_conservative, afterClaude.used_non_gemini_model]).toEqual(["true", "true", "true"]);
	});

	it("routes an effort tier to its SKU and sends the SKU's own thinking", async () => {
		const { calls } = recordGoogleRequests(() => sseResponse([OK_CHUNK]));
		await streamSimpleAntigravity(antigravityModel("claude-opus-5-5"), context, { apiKey: apiKey(), reasoning: "high" as never }).result();
		const body = calls[0]!.body as Record<string, any>;
		expect(body.model).toBe("claude-opus-5-5-high");
		expect(body.request.labels.model_enum).toBe("MODEL_PLACEHOLDER_M402");
		expect(body.request.generationConfig.maxOutputTokens).toBe(128000);
		expect(body.request.generationConfig.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "HIGH" });
	});

	it("restates a forced tool choice for Gemini, whose route drops toolConfig", async () => {
		const { calls } = recordGoogleRequests(() => sseResponse([OK_CHUNK]));
		await streamSimpleAntigravity(
			antigravityModel("gemini-3.1-pro"),
			{ ...context, tools: [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } as never }] },
			{ apiKey: apiKey(), toolChoice: { type: "tool", name: "read" }, reasoning: "low" as never },
		).result();
		const body = calls[0]!.body as Record<string, any>;
		// Exactly the header set of the captured agy consumer requests, less the Accept-Encoding Go adds.
		expect([...calls[0]!.headers.keys()].sort()).toEqual(["authorization", "content-type", "user-agent"]);
		expect(body.request.toolConfig.functionCallingConfig).toEqual({ mode: "ANY", allowedFunctionNames: ["read"] });
		expect(body.request.contents.at(-1).parts[0].text).toContain("TOOL-ONLY TURN");
		expect(body.model).toBe("gemini-3.1-pro-low");
	});
});

describe("system prompt delivery", () => {
	// The shape omp 19.8.2 sends: the core template (with the skills list),
	// eval tool guidance, then the project block.
	const core = `# Engineering\nCore rules.\n${"x".repeat(20_000)}\n\n<skills>\n- demo: Demo skill.\n</skills>\n\n# Tool Inventory\nread, bash`;
	const toolGuidance = "When committing, use the eval `commit` namespace.";
	const projectBlock = `<project-context>\n<workstation>\n- Host: test\n</workstation>\n</project-context>\n\n<critical>\n- Each response MUST advance the task.\n</critical>`;
	const systemPrompt = [core, toolGuidance, projectBlock];
	const delivered = `<system-context>\n${core}\n\n${toolGuidance}\n\n${projectBlock}\n</system-context>`;
	const reply = {
		role: "assistant",
		api: "google-antigravity-ext",
		provider: PROVIDER_ID,
		model: "gemini-3.1-pro",
		content: [{ type: "text", text: "Hello." }],
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 2,
	};
	const send = async (system: string[], messages: unknown[]) => {
		const { calls } = recordGoogleRequests(() => sseResponse([OK_CHUNK]));
		await streamSimpleAntigravity(
			antigravityModel("gemini-3.1-pro"),
			{ systemPrompt: system, messages: messages as never },
			{ apiKey: apiKey(), reasoning: "low" as never },
		).result();
		return (calls[0]!.body as Record<string, any>).request as {
			systemInstruction?: { parts: { text: string }[] };
			contents: { role: string; parts: { text?: string }[] }[];
		};
	};

	it("sends the whole system prompt at the start of the first user turn and no system instruction, the same way on every request", async () => {
		const messages = [{ role: "user", content: "hi", timestamp: 1 }];
		const stored = structuredClone(messages);
		const first = await send(systemPrompt, messages);
		expect(first.systemInstruction).toBeUndefined();
		expect(first.contents[0]!.parts).toEqual([{ text: delivered }, { text: "hi" }]);
		expect(messages).toEqual(stored);
		const second = await send(systemPrompt, [...messages, reply, { role: "user", content: "and now?", timestamp: 3 }]);
		expect(second.systemInstruction).toBeUndefined();
		expect(second.contents[0]).toEqual(first.contents[0]!);
		expect(JSON.stringify(second.contents).split("<system-context>").length - 1).toBe(1);
		expect(second.contents.at(-1)!.parts).toEqual([{ text: "and now?" }]);
	});

	it("keeps the system instruction when no user turn exists, and adds nothing without a system prompt", () => {
		const toolResultsOnly = [{ role: "user", parts: [{ functionResponse: { name: "read", response: {} } }] }];
		expect(moveSystemContext(systemPrompt, toolResultsOnly as never)).toBeUndefined();
		expect(moveSystemContext(systemPrompt, [])).toBeUndefined();
		const contents = [{ role: "user", parts: [{ text: "hi" }] }];
		expect(moveSystemContext(["  ", ""], contents)).toBeUndefined();
		const already = [{ role: "user", parts: [{ text: delivered }, { text: "hi" }] }];
		expect(moveSystemContext(systemPrompt, already)).toEqual(already);
	});
});

describe("cooldown latch", () => {
	it("is shared between instances through the state file, extends to the later deadline, and expires", () => {
		const start = Date.now();
		const now = vi.spyOn(Date, "now").mockReturnValue(start);
		const a = new ProviderCooldowns({ cooldownMs: 60_000 });
		const b = new ProviderCooldowns({ cooldownMs: 60_000 });
		a.trip(PROVIDER_ID, "first refusal");
		expect(b.isCooling(PROVIDER_ID)).toBe(true);
		now.mockReturnValue(start + 30_000);
		b.trip(PROVIDER_ID, "second refusal");
		expect(a.until(PROVIDER_ID)).toBe(start + 90_000);
		expect(() => a.assertReady(PROVIDER_ID)).toThrow("second refusal");
		now.mockReturnValue(start + 90_001);
		expect(a.isCooling(PROVIDER_ID)).toBe(false);
		expect(b.isCooling(PROVIDER_ID)).toBe(false);
	});

	it("follows OMP_ANTIGRAVITY_COOLDOWN_MINUTES, and 0 turns the latch off", () => {
		process.env.OMP_ANTIGRAVITY_COOLDOWN_MINUTES = "0";
		const latch = new ProviderCooldowns();
		expect(latch.trip(PROVIDER_ID, "refusal")).toBeUndefined();
		expect(latch.isCooling(PROVIDER_ID)).toBe(false);
		process.env.OMP_ANTIGRAVITY_COOLDOWN_MINUTES = "5";
		const until = latch.trip(PROVIDER_ID, "refusal")!;
		expect(until - Date.now()).toBeGreaterThan(4 * 60_000);
		expect(until - Date.now()).toBeLessThanOrEqual(5 * 60_000);
	});
});

describe("oauth", () => {
	it("refreshes with the stored refresh token and keeps project, tier, and identity", async () => {
		const { calls } = recordGoogleRequests(() => Response.json({ access_token: "new-access", expires_in: 3600 }));
		const refreshed = await refreshAntigravityToken(
			{ access: "old", refresh: "refresh-1", expires: 0, projectId: "proj", email: "a@example.test", userTier: "standard-tier" } as never,
		);
		expect(calls[0]?.url).toBe("https://oauth2.googleapis.com/token");
		const form = new URLSearchParams(String(calls[0]?.body));
		expect(form.get("grant_type")).toBe("refresh_token");
		expect(form.get("refresh_token")).toBe("refresh-1");
		expect(refreshed).toMatchObject({ access: "new-access", refresh: "refresh-1", projectId: "proj", userTier: "standard-tier", email: "a@example.test" });
		expect(refreshed.expires).toBeGreaterThan(Date.now() + 3_000_000);
		expect(refreshed.expires).toBeLessThan(Date.now() + 3_600_000);
	});

	const AICODE = "https://www.googleapis.com/auth/aicode";
	/** A token endpoint, Cloud Code Assist, and nothing else; every request recorded. */
	const signInGoogle = (tokenResponse: Record<string, unknown>) => {
		const google = recordGoogleRequests(index => {
			const url = google.calls[index]!.url;
			if (url.endsWith("/token")) return Response.json(tokenResponse);
			if (url.endsWith(":loadCodeAssist")) return Response.json({ currentTier: { id: "standard-tier" }, cloudaicompanionProject: "proj-1" });
			return Response.json({ error: `unexpected ${url}` }, { status: 500 });
		});
		return google.calls;
	};
	const signInCallbacks = (paste: (authUrl: URL) => string, onManualCodeInput = true) => {
		const authUrl = Promise.withResolvers<URL>();
		const prompts: string[] = [];
		const progress: string[] = [];
		const callbacks = {
			onAuth: (info: { url: string }) => authUrl.resolve(new URL(info.url)),
			onProgress: (message: string) => progress.push(message),
			onPrompt: async ({ message }: { message: string }) => {
				prompts.push(message);
				return prompts.length === 1 ? "yes" : paste(await authUrl.promise);
			},
			...(onManualCodeInput ? { onManualCodeInput: async () => paste(await authUrl.promise) } : {}),
		};
		return { callbacks, authUrl: authUrl.promise, prompts, progress };
	};
	const idToken = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

	it("signs in as agy 1.6.1 does: its authorize URL, a pasted code, its code exchange, the email from the id_token", async () => {
		const scope = `openid ${AICODE} https://www.googleapis.com/auth/cloud-platform`;
		const calls = signInGoogle({
			access_token: "login-access",
			refresh_token: "login-refresh",
			expires_in: 3599,
			scope,
			token_type: "Bearer",
			id_token: idToken({ email: "a@example.test" }),
		});
		const { callbacks, authUrl, progress } = signInCallbacks(() => "4/0Acode-1");
		const credentials = await loginAntigravity(callbacks as never);
		const url = await authUrl;

		expect(`${url.origin}${url.pathname}`).toBe("https://accounts.google.com/o/oauth2/auth");
		// Go's url.Values.Encode: keys sorted, spaces as `+`, `:` and `/` escaped.
		expect([...url.searchParams.keys()]).toEqual([
			"access_type",
			"client_id",
			"code_challenge",
			"code_challenge_method",
			"prompt",
			"redirect_uri",
			"response_type",
			"scope",
			"state",
		]);
		expect(url.search).toContain("&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&");
		expect(url.searchParams.get("access_type")).toBe("offline");
		expect(url.searchParams.get("client_id")).toStartWith("1071006060591-");
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("prompt")).toBe("consent");
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.search).toContain(
			"&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.email+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.profile+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcclog+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fexperimentsandconfigs+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Faicode+openid&",
		);
		expect(url.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{22}$/);
		expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);

		// Only the code exchange, then project discovery: no userinfo lookup, as agy reads the email from the id_token.
		expect(calls[0]?.url).toBe("https://oauth2.googleapis.com/token");
		expect(new Set(calls.slice(1).map(call => call.url))).toEqual(new Set(["https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist"]));
		const exchange = calls[0]!;
		// golang.org/x/oauth2's default client (HTTP/2), only Content-Type set, no `scope` that could narrow the grant.
		expect(exchange.client).toBe("updater");
		expect([...exchange.headers]).toEqual([["content-type", "application/x-www-form-urlencoded"]]);
		const form = String(exchange.body).split("&").map(field => field.split("="));
		expect(form.map(([key]) => key)).toEqual(["client_id", "client_secret", "code", "code_verifier", "grant_type", "redirect_uri"]);
		const fields = new URLSearchParams(String(exchange.body));
		expect(String(exchange.body)).toContain("&code=4%2F0Acode-1&");
		expect(fields.get("grant_type")).toBe("authorization_code");
		expect(fields.get("redirect_uri")).toBe("https://antigravity.google/oauth-callback");
		expect(fields.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(Bun.SHA256.hash(fields.get("code_verifier")!, "base64url")).toBe(url.searchParams.get("code_challenge")!);

		expect(credentials).toMatchObject({
			access: "login-access",
			refresh: "login-refresh",
			email: "a@example.test",
			scope,
			projectId: "proj-1",
			userTier: "standard-tier",
		});
		expect(progress.some(message => message.includes("aicode"))).toBe(false);
	});

	it("takes the pasted address of the page Google lands on, and asks with a plain prompt where the host has no paste prompt", async () => {
		const calls = signInGoogle({ access_token: "a", refresh_token: "r", expires_in: 3599, scope: AICODE });
		const { callbacks, prompts } = signInCallbacks(
			url => `https://antigravity.google/oauth-callback?state=${url.searchParams.get("state")}&code=4%2F0Acode-2&scope=x`,
			false,
		);
		await loginAntigravity(callbacks as never);
		expect(prompts).toHaveLength(2);
		expect(new URLSearchParams(String(calls[0]!.body)).get("code")).toBe("4/0Acode-2");
	});

	it("tells the user to sign in again when the grant lacks aicode", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			signInGoogle({ access_token: "a", refresh_token: "r", expires_in: 3599, scope: "openid https://www.googleapis.com/auth/cloud-platform" });
			const { callbacks, progress } = signInCallbacks(() => "4/0Acode-3");
			await loginAntigravity(callbacks as never);
			expect(progress.filter(message => message.includes("omp login google-antigravity"))).toHaveLength(1);

			// A stored login from before scopes were recorded learns its grant from the next refresh, which asks for no scope.
			const calls = signInGoogle({ access_token: "new", expires_in: 3599, scope: "https://www.googleapis.com/auth/cloud-platform openid" });
			const stored = { access: "old", refresh: "r-old", expires: 0, projectId: "p", email: "old@example.test" };
			const refreshed = await refreshAntigravityToken(stored);
			await refreshAntigravityToken(refreshed);
			expect(refreshed.scope).toBe("https://www.googleapis.com/auth/cloud-platform openid");
			expect(calls[0]!.client).toBe("api");
			expect(new URLSearchParams(String(calls[0]!.body)).has("scope")).toBe(false);
			const notices = warn.mock.calls.map(([message]) => String(message)).filter(message => message.includes("aicode"));
			expect(notices.filter(message => message.includes("old@example.test"))).toHaveLength(1);

			// A refresh response without `scope` keeps the recorded grant.
			signInGoogle({ access_token: "newer", expires_in: 3599 });
			expect((await refreshAntigravityToken({ ...refreshed, scope: `${AICODE} openid` })).scope).toBe(`${AICODE} openid`);
		} finally {
			warn.mockRestore();
		}
	});

	it("refreshes only on use by default and with off: never for a usage probe or a sweep of a still-valid token, always for auth recovery", async () => {
		const now = 1_000_000;
		const credentials = (msLeft: number) => ({ access: "a", refresh: "r", expires: now + msLeft });
		for (const mode of [undefined, "session", "off"]) {
			await withEnv({ OMP_ANTIGRAVITY_REFRESH: mode }, async () => {
				expect(refreshNotNeeded(credentials(5 * 60_000), undefined, now)).toBe(true);
				expect(refreshNotNeeded(credentials(30_000), undefined, now)).toBe(false);
				expect(refreshNotNeeded(credentials(-1), "usage-probe", now)).toBe(true);
				expect(refreshNotNeeded(credentials(5 * 60_000), "auth-recovery", now)).toBe(false);
			});
		}
	});

	it("with always, refreshes whenever omp asks, usage probes and background sweeps included", async () => {
		const now = 1_000_000;
		const credentials = (msLeft: number) => ({ access: "a", refresh: "r", expires: now + msLeft });
		await withEnv({ OMP_ANTIGRAVITY_REFRESH: "always" }, async () => {
			expect(refreshNotNeeded(credentials(5 * 60_000), undefined, now)).toBe(false);
			expect(refreshNotNeeded(credentials(30_000), "usage-probe", now)).toBe(false);
		});
	});

	it("refreshes nothing while the provider is paused, in every mode", async () => {
		new ProviderCooldowns().trip(PROVIDER_ID, "refusal");
		const expired = { access: "a", refresh: "r", expires: 0 };
		for (const mode of ["session", "always", "off"]) {
			await withEnv({ OMP_ANTIGRAVITY_REFRESH: mode }, async () => {
				expect(refreshNotNeeded(expired, undefined)).toBe(true);
				expect(refreshNotNeeded(expired, "auth-recovery")).toBe(true);
			});
		}
	});

	it("reports the token endpoint's refusal code", async () => {
		recordGoogleRequests(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
		await expect(refreshAntigravityToken({ access: "a", refresh: "r", expires: 0, projectId: "p" })).rejects.toMatchObject({
			code: "invalid_grant",
			status: 400,
		});
	});

	it("onboards an account without a tier and returns its project and tier", async () => {
		const responses = [
			Response.json({ allowedTiers: [{ id: "free-tier" }] }),
			Response.json({ name: "operations/1", done: false }),
			Response.json({ name: "operations/1", done: true, response: { "@type": "x", cloudaicompanionProject: "proj-9" } }),
			Response.json({ currentTier: { id: "free-tier" }, cloudaicompanionProject: "proj-9" }),
			Response.json({ currentTier: { id: "free-tier" }, cloudaicompanionProject: "proj-9" }),
		];
		const { calls } = recordGoogleRequests(index => responses[index]!);
		await expect(discoverProject("token")).resolves.toEqual({ projectId: "proj-9", userTier: "free-tier" });
		expect(calls.map(call => new URL(call.url).pathname)).toEqual([
			"/v1internal:loadCodeAssist",
			"/v1internal:onboardUser",
			"/v1internal/operations/1",
			"/v1internal:loadCodeAssist",
			"/v1internal:loadCodeAssist",
		]);
		expect(calls[0]?.body).toEqual({ metadata: { ideType: "ANTIGRAVITY" } });
		// Control-plane calls carry the same CLI header set as generate requests.
		expectCapturedHeaders(calls[0]!, "token");
	});

	it("encodes the structured API key, which the transport parses back", () => {
		const key = antigravityApiKey({ access: "tok", refresh: "r", expires: 123, projectId: "p", email: "e@x", accountId: "acc", userTier: "t" } as never);
		expect(parseAntigravityCredentials(key)).toEqual({ accessToken: "tok", projectId: "p", userTier: "t", refreshToken: "r", expiresAt: 123_000, email: "e@x", accountId: "acc" });
	});
});

describe("discovery", () => {
	const payload = parseAntigravityDiscoveryResponse({
		models: {
			"claude-opus-5-5-low": { displayName: "Claude Opus 5.5", model: "MODEL_PLACEHOLDER_M400", maxOutputTokens: 128000, thinkingLevel: 1, supportsThinking: true, supportsImages: true, maxTokens: 1000000 },
			"claude-opus-5-5-high": { displayName: "Claude Opus 5.5", model: "MODEL_PLACEHOLDER_M402", maxOutputTokens: 128000, thinkingLevel: 3, supportsThinking: true, supportsImages: true, maxTokens: 1000000 },
			"gemini-3.1-flash-lite": { displayName: "Gemini 3.1 Flash Lite" },
			"gemini-3-pro-image": { displayName: "Gemini 3 Pro Image" },
			"gemini-4-argon-disabled": { disabled: true },
			"gemini-4-neon-high": { displayName: "Gemini Neon (High)", model: "MODEL_PLACEHOLDER_M532", thinkingLevel: 3, isInternal: true },
			chat_20706: { displayName: "internal" },
			"gemini-3-flash": {},
		},
		imageGenerationModelIds: ["gemini-3-pro-image"],
	})!;

	it("collapses tier SKUs, fills unknown capabilities from the bundled row, keeps internal rows, and drops dead rows", () => {
		const roster = buildDiscoveredRoster(payload, "https://daily-cloudcode-pa.googleapis.com");
		const ids = roster.models.map(model => model.id).sort();
		expect(ids).toEqual(["claude-opus-5-5", "gemini-3-pro-image", "gemini-3.1-flash-lite", "gemini-4-neon"]);
		expect(roster.routing["claude-opus-5-5"]?.effortRouting).toMatchObject({ low: "claude-opus-5-5-low", high: "claude-opus-5-5-high" });
		expect(roster.profiles["claude-opus-5-5-high"]).toEqual({ modelEnum: "MODEL_PLACEHOLDER_M402", maxOutputTokens: 128000, thinkingLevel: "HIGH" });
		const lite = roster.models.find(model => model.id === "gemini-3.1-flash-lite")!;
		expect(lite.input).toEqual(["text", "image"]);
		expect(lite.reasoning).toBe(true);
		const image = roster.models.find(model => model.id === "gemini-3-pro-image")!;
		expect(image).toMatchObject({ kind: "image", api: "google-generative-ai" });
	});

	const kestrel = (displayName: string, thinkingLevel: number | undefined, model: string) => ({
		displayName: `Gemini Kestrel (${displayName})`,
		thinkingLevel,
		model,
		supportsThinking: true,
		maxTokens: 1048576,
		maxOutputTokens: 262144,
	});

	it("lists an unknown Gemini family as one model whose efforts still reach their own SKUs after a restart", async () => {
		const models = {
			"gemini-kestrel-tiered-xhigh": kestrel("XHigh", 100, "TIERED_XHIGH"),
			"gemini-kestrel-tiered-high": kestrel("High", 3, "TIERED_HIGH"),
			"gemini-kestrel-high": kestrel("High", 3, "HIGH"),
			"gemini-kestrel-medium": kestrel("Medium", 2, "MEDIUM"),
			"gemini-kestrel-low": kestrel("Low", 1, "LOW"),
		};
		recordGoogleRequests(() => Response.json({ models }));
		const rows = await fetchAntigravityModels(apiKey());
		expect(rows.map(row => [row.id, row.name])).toEqual([["gemini-kestrel", "Gemini Kestrel"]]);

		// The next process has the host's cached row and the state file, and runs no discovery.
		resetWireStateForTest();
		const model = hostModel(JSON.parse(JSON.stringify(rows[0])));
		expect(model.thinking).toMatchObject({ mode: "google-level", efforts: ["low", "medium", "high", "xhigh"], requiresEffort: true });
		const { calls } = recordGoogleRequests(() => sseResponse([OK_CHUNK]));
		for (const reasoning of ["low", "medium", "high", "xhigh", undefined]) {
			await streamSimpleAntigravity(model, context, { apiKey: apiKey(), reasoning: reasoning as never }).result();
		}
		const sent = calls.map(call => call.body as Record<string, any>);
		expect(sent.map(body => [body.model, body.request.labels.model_enum, body.request.generationConfig.thinkingConfig.thinkingLevel])).toEqual([
			["gemini-kestrel-low", "LOW", "LOW"],
			["gemini-kestrel-medium", "MEDIUM", "MEDIUM"],
			["gemini-kestrel-high", "HIGH", "HIGH"],
			["gemini-kestrel-tiered-xhigh", "TIERED_XHIGH", "xhigh"],
			["gemini-kestrel-low", "LOW", "LOW"],
		]);
	});

	it.each([
		["a suffix that is not the advertised level", { "gemini-kestrel-high": kestrel("High", 2, "HIGH") }],
		["a missing level", { "gemini-kestrel-high": kestrel("High", undefined, "HIGH") }],
		["a live bare id", { "gemini-kestrel-high": kestrel("High", 3, "HIGH"), "gemini-kestrel": { displayName: "Gemini Kestrel" } }],
		["a different output cap", { "gemini-kestrel-high": { ...kestrel("High", 3, "HIGH"), maxOutputTokens: 65536 } }],
		["a different context window", { "gemini-kestrel-high": { ...kestrel("High", 3, "HIGH"), maxTokens: 200000 } }],
		["a single level", { "gemini-kestrel-tiered-low": kestrel("Low", 1, "TIERED_LOW") }],
	])("keeps Gemini tier SKUs apart on %s", (_reason, others) => {
		const models = { "gemini-kestrel-low": kestrel("Low", 1, "LOW"), ...others };
		const roster = buildDiscoveredRoster({ models }, "https://daily-cloudcode-pa.googleapis.com");
		expect(roster.models.map(model => model.id).sort()).toEqual(Object.keys(models).sort());
	});

	it("asks for the roster with the project alone, naming no tier, as agy does", async () => {
		const { calls } = recordGoogleRequests(() => Response.json({ models: {} }));
		await fetchAntigravityModels(apiKey(0, { userTier: "standard-tier" }));
		expect(calls.map(call => call.body)).toEqual([{ project: "project-0" }]);
		expectCapturedHeaders(calls[0]!, "access-0");
	});

	it("refreshes nothing: an expired token or a cooling provider sends no request", async () => {
		const { calls } = recordGoogleRequests(() => Response.json({ models: {} }));
		await expect(fetchAntigravityModels(apiKey(0, { expiresAt: Date.now() - 1 }))).rejects.toThrow("expired");
		new ProviderCooldowns().trip(PROVIDER_ID, "refusal");
		await expect(fetchAntigravityModels(apiKey())).rejects.toThrow("paused");
		expect(calls).toHaveLength(0);
	});
});

describe("usage", () => {
	it("parses the quota summary into per-counter limits", async () => {
		const { calls } = recordGoogleRequests(() =>
			Response.json({
				groups: [
					{ displayName: "Gemini", buckets: [{ bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.25, resetTime: "2030-01-01T00:00:00Z" }] },
					{ displayName: "Claude and GPT", buckets: [{ bucketId: "3p-5h", window: "5h", remainingFraction: 0.05 }] },
				],
			}),
		);
		const report = await fetchAntigravityUsage(
			{ provider: PROVIDER_ID, credential: { type: "oauth", accessToken: "tok", projectId: "proj", accountId: "acc" } } as never,
			{ fetch: hostFetch } as never,
		);
		expect(calls[0]?.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary");
		expect(calls[0]?.body).toEqual({ project: "proj" });
		expectCapturedHeaders(calls[0]!, "tok");
		expect(report?.limits.map(limit => [limit.id, limit.status])).toEqual([
			["google-antigravity:anthropic:default:3p-5h", "warning"],
			["google-antigravity:openai:default:3p-5h", "warning"],
			["google-antigravity:google:default:gemini-weekly", "ok"],
		]);
	});

	it("probes nothing while the provider cools down", async () => {
		new ProviderCooldowns().trip(PROVIDER_ID, "refusal");
		const { calls } = recordGoogleRequests(() => Response.json({}));
		const report = await fetchAntigravityUsage({ provider: PROVIDER_ID, credential: { type: "oauth", accessToken: "t", projectId: "p" } } as never, { fetch: hostFetch } as never);
		expect(report).toBeNull();
		expect(calls).toHaveLength(0);
	});
});


describe("host compatibility guard", () => {
	it("finds every internal the provider calls on the tested omp", () => {
		expect(missingHostExports()).toEqual([]);
		expect(hostBelowFloor()).toBeUndefined();
	});

	it("refuses an omp older than the floor and accepts later releases", () => {
		expect(hostBelowFloor("19.7.1")).toBe("19.7.1");
		expect(hostBelowFloor("19.8.2")).toBeUndefined();
		expect(hostBelowFloor("19.10.0")).toBeUndefined();
		expect(hostBelowFloor("19.9.0-canary.1")).toBeUndefined();
	});

	it("names each missing export", () => {
		expect(missingHostExports([["host-module", { present: 1 }, ["present", "gone"]]])).toEqual(["host-module#gone"]);
	});
});

describe("omp 19.8.2 transport compatibility", () => {
	it("heals leaked thinking markup from visible text", async () => {
		recordGoogleRequests(() =>
			sseResponse([
				{
					response: {
						candidates: [
							{
								content: { role: "model", parts: [{ text: "<think>plan</think>answer" }] },
								finishReason: "STOP",
							},
						],
						usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2 },
					},
				},
			]),
		);
		const result = await streamSimpleAntigravity(
			antigravityModel("gemini-3.1-pro"),
			{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
			{ apiKey: apiKey(), reasoning: "low" as never },
		).result();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toMatchObject([
			{ type: "thinking", thinking: "plan" },
			{ type: "text", text: "answer" },
		]);
	});

	it("unwraps PreparedAnthropicImageContext on Claude models", async () => {
		const { calls } = recordGoogleRequests(() => sseResponse([OK_CHUNK]));
		const result = await streamSimpleAntigravity(
			antigravityModel("claude-opus-4-6"),
			{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
			{ apiKey: apiKey(), reasoning: "low" as never },
		).result();
		expect(result.stopReason).toBe("stop");
		const contents = (calls[0]!.body as Record<string, any>).request.contents as Array<{ role: string; parts: Array<{ text?: string }> }>;
		expect(contents[0]?.parts).toEqual([{ text: "hi" }]);
	});
});
