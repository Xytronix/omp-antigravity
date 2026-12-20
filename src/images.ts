/**
 * Image generation through Cloud Code Assist. The account's roster names its image SKU
 * (`imageGenerationModelIds`); the request is a one-shot `streamGenerateContent`
 * with `responseModalities: ["IMAGE"]`. Failures go through the same
 * classifier as chat: an unattributed 429 is never retried and trips the
 * provider cooldown. Requests go straight to Google's daily Cloud Code Assist
 * host, with no failover host.
 */
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { GeneratedImage, ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "@oh-my-pi/pi-ai/images";
import { mapGoogleUsage } from "@oh-my-pi/pi-ai/providers/google-shared";
import type { UsageMetadata } from "@oh-my-pi/pi-ai/providers/google-types";
import type { Api, Model, Usage } from "@oh-my-pi/pi-ai/types";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { readSseJson } from "@oh-my-pi/pi-utils";
import {
	ensureAntigravityVersion,
	getAntigravityEnvelopeUserAgent,
	getAntigravityHeaders,
	newAntigravityTraceId,
	sendsCorrelationHeaders,
} from "./client-identity";
import { ANTIGRAVITY_DAILY_ENDPOINT, PROVIDER_ID } from "./constants";
import { providerCooldowns } from "./cooldown";
import { parseAntigravityCredentials } from "./credentials";
import { cloudCodeAssistError } from "./errors";
import { googleFetch } from "./google-http";
import { hostRoot } from "./host-root";
import { fetchAntigravityDiscoveryResponse } from "./models/discovery";
import { routingFor } from "./models/wire-state";

const IMAGE_SYSTEM_INSTRUCTION =
	"You are an AI image generator. Generate images based on user descriptions. Focus on creating high-quality, visually appealing images that match the user's request.";

interface AntigravityChunk {
	response?: {
		candidates?: Array<{
			content?: { parts?: Array<{ text?: string; inlineData?: { data?: string; mimeType?: string } }> };
		}>;
		usageMetadata?: UsageMetadata;
	};
}

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** Short readable text of an error body: its `error.message` when JSON, else the raw text. */
function errorMessage(text: string): string {
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed && typeof parsed === "object" && "error" in parsed) {
			const { error } = parsed;
			if (error && typeof error === "object" && "message" in error && typeof error.message === "string") return error.message;
		}
	} catch {
		// Not JSON.
	}
	return text.slice(0, 500);
}

export function buildImageRequest(
	request: ImageGenerationRequest,
	model: string,
	projectId: string,
): Record<string, unknown> {
	const parts: Array<{ text?: string; inlineData?: GeneratedImage }> = (request.inputImages ?? []).map(image => ({
		inlineData: image,
	}));
	parts.push({ text: request.prompt });
	const imageConfig =
		request.aspectRatio || request.imageSize ? { aspectRatio: request.aspectRatio, imageSize: request.imageSize } : undefined;
	return {
		project: projectId,
		model,
		request: {
			contents: [{ role: "user", parts }],
			systemInstruction: { parts: [{ text: IMAGE_SYSTEM_INSTRUCTION }] },
			generationConfig: {
				responseModalities: ["IMAGE"],
				...(imageConfig ? { imageConfig } : {}),
				candidateCount: request.count ?? 1,
			},
			safetySettings: [
				{ category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH" },
				{ category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_ONLY_HIGH" },
				{ category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_ONLY_HIGH" },
				{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_ONLY_HIGH" },
				{ category: "HARM_CATEGORY_CIVIC_INTEGRITY", threshold: "BLOCK_ONLY_HIGH" },
			],
		},
		requestId: `agent-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
		userAgent: getAntigravityEnvelopeUserAgent(),
	};
}

async function parseSse(model: Model<Api>, response: Response, signal?: AbortSignal): Promise<ImageGenerationResult> {
	if (!response.body) {
		throw new AIError.ProviderResponseError("Antigravity image response has no body", { kind: "empty-body" });
	}
	const images: GeneratedImage[] = [];
	const texts: string[] = [];
	let wireUsage: UsageMetadata | undefined;
	for await (const chunk of readSseJson<AntigravityChunk>(response.body, signal)) {
		for (const candidate of chunk.response?.candidates ?? []) {
			for (const part of candidate.content?.parts ?? []) {
				if (part.text) texts.push(part.text);
				if (part.inlineData?.data && part.inlineData.mimeType) {
					images.push({ data: part.inlineData.data, mimeType: part.inlineData.mimeType });
				}
			}
		}
		wireUsage = chunk.response?.usageMetadata ?? wireUsage;
	}
	const usage = wireUsage ? mapGoogleUsage(wireUsage) : emptyUsage();
	if (wireUsage && !wireUsage.totalTokenCount) {
		usage.totalTokens =
			(wireUsage.promptTokenCount ?? 0) + (wireUsage.candidatesTokenCount ?? 0) + (wireUsage.thoughtsTokenCount ?? 0);
	}
	calculateCost(model, usage);
	const text = texts.join(" ").trim();
	return { images, ...(text ? { text } : {}), usage };
}

/** The `generateImage` provider hook. */
export async function generateAntigravityImage(
	model: Model<Api>,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	const response = await hostRoot.withAuth(
		options.apiKey,
		async rawKey => {
			providerCooldowns.assertReady(PROVIDER_ID);
			const credentials = parseAntigravityCredentials(rawKey);
			await ensureAntigravityVersion(options.signal);
			// The daily host, as agy uses; an explicitly configured base URL replaces it.
			const endpoint = model.baseUrl.replace(/\/+$/, "") || ANTIGRAVITY_DAILY_ENDPOINT;
			const advertisedImageModel = async (): Promise<string | undefined> => {
				const advertised = await fetchAntigravityDiscoveryResponse({
					token: credentials.accessToken,
					projectId: credentials.projectId,
					endpoint,
					signal: options.signal,
				});
				return advertised && "payload" in advertised
					? advertised.payload.imageGenerationModelIds?.find(id => id.length > 0)
					: undefined;
			};
			const send = (targetModel: string): Promise<Response> => {
				const body = buildImageRequest(request, targetModel, credentials.projectId);
				return googleFetch(`${endpoint}/v1internal:streamGenerateContent?alt=sse`, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${credentials.accessToken}`,
						"Content-Type": "application/json",
						...getAntigravityHeaders(),
						// Correlation headers only for the hub; the captured CLI sends none.
						...(sendsCorrelationHeaders()
							? { "x-cloudaicompanion-trace-id": newAntigravityTraceId(), "X-Aicode-Request-Id": String(body.requestId) }
							: {}),
					},
					body: JSON.stringify(body),
					signal: options.signal,
				});
			};
			// The stored roster names the SKU. The account's roster is fetched only for a
			// configured host, which the stored one may not describe, or once the SKU 404s.
			const stored = routingFor(model.id)?.requestModelId ?? model.id;
			const custom = endpoint !== ANTIGRAVITY_DAILY_ENDPOINT;
			const targetModel = custom ? ((await advertisedImageModel()) ?? stored) : stored;
			let result = await send(targetModel);
			if (result.status === 404 && !custom) {
				const advertised = await advertisedImageModel();
				if (advertised && advertised !== targetModel) {
					await result.body?.cancel();
					result = await send(advertised);
				}
			}
			if (result.ok) return result;
			const text = await result.text();
			throw cloudCodeAssistError(
				PROVIDER_ID,
				result.status,
				result.headers,
				text,
				`${model.provider}/${model.id} image request failed (${result.status}): ${errorMessage(text)}`,
				() => {
					const until = providerCooldowns.trip(PROVIDER_ID, "Cloud Code Assist refused an image request without naming a quota");
					return until === undefined ? undefined : `${PROVIDER_ID} requests are paused until ${new Date(until).toISOString()}.`;
				},
			);
		},
		{ signal: options.signal },
	);
	return parseSse(model, response, options.signal);
}
