/**
 * Speech to text through a Gemini chat model: Cloud Code Assist serves no transcription model, so the audio goes
 * inline ahead of the text of an ordinary chat request, over the chat transport with its cooldown, refusal handling
 * and retries.
 */
import * as AIError from "@oh-my-pi/pi-ai/error";
import { TranscriptionApiError, type TranscriptionOptions, type TranscriptionRequest, type TranscriptionResult } from "@oh-my-pi/pi-ai/transcription";
import type { Api, Context, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { endpointFor, PROVIDER_API, PROVIDER_ID, TRANSCRIPTION_BASE_URL } from "./constants";
import { isUnattributedRejection, terminalRefusalError } from "./errors";
import { hostRoot } from "./host-root";
import type { AntigravityModelConfig } from "./models/catalog";
import { streamSimpleAntigravity } from "./transport/stream-simple";

/** Transcription model id to the chat model that serves it. Google serves gemini-3-flash without listing it. */
const CHAT_MODELS: Readonly<Record<string, string>> = {
	"gemini-3-flash-transcribe": "gemini-3-flash",
	"gemini-2.5-flash-transcribe": "gemini-2.5-flash",
};

export const TRANSCRIPTION_ROWS: readonly AntigravityModelConfig[] = [
	["gemini-3-flash-transcribe", "Gemini 3 Flash (transcribe)"],
	["gemini-2.5-flash-transcribe", "Gemini 2.5 Flash (transcribe)"],
].map(([id, name]) => ({
	id: id!,
	name: name!,
	// omp lists speech-to-text models by api; the address keeps its own transport for this one from sending anything.
	api: "openai-transcriptions" as Api,
	baseUrl: TRANSCRIPTION_BASE_URL,
	kind: "stt" as Model["kind"],
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 0,
	maxTokens: 0,
	supportsTools: false,
}));

/**
 * Whether this omp hands transcriptions to the provider's `transcribe`. On one that does not, the rows must stay
 * unregistered: omp would send the audio and the Google token through its OpenAI transport.
 */
export function hostTranscribes(): boolean {
	return "getProviderTranscribe" in ModelRegistry.prototype;
}

const INSTRUCTION =
	"You are a speech-to-text engine. Transcribe the attached audio verbatim, in the language spoken. " +
	"Output only the transcript text: no quotes, labels, timestamps, translations, summaries, or commentary. " +
	"If the audio contains no speech, output nothing.";

const QUOTES: readonly (readonly [open: string, close: string])[] = [
	['"', '"'],
	["'", "'"],
	["\u201c", "\u201d"],
	["\u2018", "\u2019"],
	["\u00ab", "\u00bb"],
];

/** The transcript without a code fence or quotes the model put around all of it. */
export function unwrapTranscript(raw: string): string {
	let text = raw.trim();
	const fenced = /^```[\w-]*\n([\s\S]*?)\n?```$/.exec(text);
	if (fenced) text = fenced[1]!.trim();
	for (;;) {
		const pair = QUOTES.find(([open, close]) => text.length >= 2 && text.startsWith(open) && text.endsWith(close));
		if (!pair) return text;
		const inner = text.slice(1, -1);
		// `"a" and "b"` is quoted speech, not a wrapper.
		if (inner.includes(pair[0]) || inner.includes(pair[1])) return text;
		text = inner.trim();
	}
}

/** The `transcribe` provider hook. */
export async function transcribeAntigravity(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
): Promise<TranscriptionResult> {
	const label = `${model.provider}/${model.id}`;
	if (request.timestampGranularities?.length) {
		throw new AIError.ValidationError(`${label} does not support timestamp granularities`);
	}
	if (!request.mimeType.startsWith("audio/")) {
		throw new AIError.ValidationError(`${label} needs an audio/* MIME type, got ${request.mimeType}`);
	}
	const chatModel = CHAT_MODELS[model.id];
	if (!chatModel) throw new AIError.ValidationError(`${label} is not a transcription model`);
	const bytes = request.audio instanceof Uint8Array ? request.audio : new Uint8Array(await request.audio.arrayBuffer());
	const audio = { inlineData: { mimeType: request.mimeType, data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64") } };
	// `reasoning: false` sends no thinking parameters: gemini-3-flash answers 400 to any explicit one.
	const wireModel = buildModel({
		id: chatModel,
		name: model.name,
		api: PROVIDER_API as Api,
		provider: PROVIDER_ID,
		baseUrl: endpointFor(model.baseUrl),
		reasoning: false,
		input: ["text"],
		cost: model.cost,
		contextWindow: null,
		maxTokens: null,
		...(model.headers ? { headers: model.headers } : {}),
	}) as Model<Api>;
	const lines = ["Transcribe this audio."];
	if (request.language) lines.push(`The spoken language is most likely ${request.language}.`);
	if (request.prompt) lines.push(`Context that may help with spelling: ${request.prompt}`);
	const context: Context = {
		systemPrompt: [INSTRUCTION],
		messages: [{ role: "user", content: lines.join("\n"), timestamp: Date.now() }],
	};
	return hostRoot.withAuth(
		options.apiKey,
		async apiKey => {
			const reply = await streamSimpleAntigravity(wireModel, context, {
				apiKey,
				signal: options.signal,
				temperature: request.temperature ?? 0,
				...(model.headers ? { headers: model.headers } : {}),
				// Chat messages have no audio block, so the audio joins the built request.
				onPayload: payload => {
					(payload as { request: { contents: { parts: unknown[] }[] } }).request.contents[0]!.parts.unshift(audio);
					return undefined;
				},
			}).result();
			if (reply.stopReason === "aborted") {
				throw options.signal?.reason instanceof Error ? options.signal.reason : new AIError.AbortError(`${label} transcription aborted`);
			}
			if (reply.stopReason === "error") {
				const message = `${label} transcription failed: ${reply.errorMessage ?? "unknown error"}`;
				if (isUnattributedRejection(reply)) throw terminalRefusalError(message);
				if (reply.errorStatus === undefined) throw new AIError.ProviderResponseError(message, { provider: model.provider });
				const error = new TranscriptionApiError(message, reply.errorStatus);
				throw AIError.isModelScopedLimit(reply) ? AIError.markModelScopedLimit(error) : error;
			}
			const text = reply.content.map(block => (block.type === "text" ? block.text : "")).join("");
			return { text: unwrapTranscript(text), usage: reply.usage };
		},
		{ signal: options.signal },
	);
}
