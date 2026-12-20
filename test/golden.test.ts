/**
 * Generate requests against agy's own: test/fixtures/agy-1.6.1-generate.json
 * holds the shape of the first two streamGenerateContent requests agy 1.6.1
 * sent in one conversation (key paths in serialization order, envelope
 * values), recorded against a localhost stub. The request this extension
 * builds for the same conversation must have that shape, apart from the
 * divergences listed in DELIBERATE, each kept on purpose.
 */
import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { PROVIDER_API, PROVIDER_ID } from "../src/constants";
import { setGoogleFetchForTesting } from "../src/google-http";
import { fetchAntigravityModels } from "../src/models/discovery";
import { streamSimpleAntigravity } from "../src/transport/stream-simple";
import golden from "./fixtures/agy-1.6.1-generate.json";
import { apiKey, OK_CHUNK, recordGoogleRequests, sseResponse, useTempStateDir } from "./helpers";

/** The roster the capture's stub served agy: its one model, as fetchAvailableModels lists it. */
const ROSTER = {
	models: {
		"gemini-3-flash-agent": {
			displayName: "Gemini 3 Flash",
			model: "MODEL_PLACEHOLDER_M132",
			maxTokens: 1048576,
			maxOutputTokens: 65536,
			supportsImages: true,
			supportsThinking: true,
			thinkingBudget: -1,
			recommended: true,
			apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
			modelProvider: "MODEL_PROVIDER_GOOGLE",
		},
	},
};

/**
 * Key paths agy sends and this extension does not:
 * - `requestType` (`"agent"`): sending it drew bare 429s.
 * - `request.systemInstruction`: the system prompt travels at the start of the
 *   first user turn instead, since Cloud Code Assist matches its refusal
 *   fingerprints against this field alone (`src/system-context.ts`).
 */
const DELIBERATE = new Set([
	"requestType",
	"request.systemInstruction",
	"request.systemInstruction.role",
	"request.systemInstruction.parts",
	"request.systemInstruction.parts[].text",
]);

/** Every key path of a JSON value in serialization order, once, `[]` for array items, nothing below a function declaration. */
function keyPaths(value: unknown, prefix = "", out: string[] = []): string[] {
	if (Array.isArray(value)) {
		if (prefix !== "request.tools[].functionDeclarations") for (const item of value) keyPaths(item, `${prefix}[]`, out);
	} else if (value && typeof value === "object") {
		for (const [key, child] of Object.entries(value)) {
			const path = prefix ? `${prefix}.${key}` : key;
			if (!out.includes(path)) out.push(path);
			keyPaths(child, path, out);
		}
	}
	return out;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const placeholders = (text: string) => text.replace(UUID, "<uuid>").replace(/\/\d{13}\//, "/<ms>/");

beforeAll(() => {
	useTempStateDir();
});
afterEach(() => {
	setGoogleFetchForTesting(undefined);
});

describe("generate requests match agy 1.6.1", () => {
	it("in key order and envelope, apart from the deliberate divergences", async () => {
		const reply = { ...OK_CHUNK, response: { ...OK_CHUNK.response, responseId: "4b58c59d-cd4d-4031-b481-d601b104d036" } };
		const recorded = recordGoogleRequests(index => (index === 0 ? Response.json(ROSTER) : sseResponse([reply])));
		const [listed] = await fetchAntigravityModels(apiKey());
		const model = buildModel({
			...listed,
			api: PROVIDER_API,
			provider: PROVIDER_ID,
			baseUrl: "https://daily-cloudcode-pa.googleapis.com",
		} as Parameters<typeof buildModel>[0]) as Model<Api>;
		const options = { apiKey: apiKey(), reasoning: "high" as never, sessionId: "golden", providerSessionState: new Map() };
		const tools = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } as never }];
		const systemPrompt = ["Be brief."];
		const first = { role: "user" as const, content: "hello", timestamp: 1 };
		const answer = await streamSimpleAntigravity(model, { systemPrompt, messages: [first], tools }, options).result();
		await streamSimpleAntigravity(
			model,
			{ systemPrompt, messages: [first, answer, { role: "user", content: "and again", timestamp: 3 }], tools },
			options,
		).result();
		const calls = recorded.calls.slice(1);
		for (const [index, captured] of [golden.firstTurn, golden.followUp].entries()) {
			const body = calls[index]!.body as Record<string, any>;
			expect(keyPaths(body)).toEqual(captured.keys.filter(path => !DELIBERATE.has(path)));
			expect(placeholders(body.requestId)).toBe(captured.requestId);
			expect(Object.fromEntries(Object.entries(body.request.labels).map(([key, value]) => [key, placeholders(String(value))]))).toEqual(
				captured.labels,
			);
			expect(body.request.generationConfig).toEqual(captured.generationConfig);
			expect(body.model).toBe(captured.model);
			expect(body.userAgent).toBe(captured.userAgent);
		}
		const [firstBody, followUpBody] = calls.map(call => call.body as Record<string, any>);
		expect(followUpBody!.request.sessionId).toBe(firstBody!.request.sessionId);
		expect(followUpBody!.request.labels.trajectory_id).toBe(firstBody!.request.labels.trajectory_id);
	});
});
