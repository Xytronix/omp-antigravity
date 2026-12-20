/**
 * Image generation through Cloud Code Assist. The account's roster names its image SKU
 * (`imageGenerationModelIds`); the request is the one agy 1.6.1 sends for its
 * generate_image tool (captured): a non-streaming `generateContent` with
 * `requestType: "image_gen"`, the prompt before any input images, and no system
 * instruction or safety settings. Failures go through the same classifier as
 * chat: an unattributed 429 is never retried and trips the provider cooldown.
 * Requests go straight to Google's daily Cloud Code Assist host, with no
 * failover host.
 */
import { randomUUID } from "node:crypto";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { GeneratedImage, ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "@oh-my-pi/pi-ai/images";
import { mapGoogleUsage } from "@oh-my-pi/pi-ai/providers/google-shared";
import type { UsageMetadata } from "@oh-my-pi/pi-ai/providers/google-types";
import type { Api, Model, Usage } from "@oh-my-pi/pi-ai/types";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { ANTIGRAVITY_ENVELOPE_USER_AGENT, antigravityHeaders, ensureAntigravityVersion } from "./client-identity";
import { ANTIGRAVITY_DAILY_ENDPOINT, PROVIDER_ID } from "./constants";
import { providerCooldowns } from "./cooldown";
import { parseAntigravityCredentials } from "./credentials";
import { cloudCodeAssistError } from "./errors";
import { googleFetch } from "./google-http";
import { hostRoot } from "./host-root";
import { fetchAntigravityDiscoveryResponse } from "./models/discovery";
import { routingFor } from "./models/wire-state";
import { scrubPromptText } from "./prompt-hygiene";

interface AntigravityImageResponse {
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
	const parts: Array<{ text?: string; inlineData?: GeneratedImage }> = [
		// The prompt is user text and gets chat's fingerprint rewrite.
		{ text: scrubPromptText(request.prompt) },
		...(request.inputImages ?? []).map(image => ({ inlineData: { mimeType: image.mimeType, data: image.data } })),
	];
	const imageConfig =
		request.aspectRatio || request.imageSize
			? { ...(request.aspectRatio ? { aspectRatio: request.aspectRatio } : {}), ...(request.imageSize ? { imageSize: request.imageSize } : {}) }
			: undefined;
	return {
		project: projectId,
		// agy's is `image_gen/<ms>/<trajectory>/<step>` within its conversation; a standalone request is step 1.
		requestId: `image_gen/${Date.now()}/${randomUUID()}/1`,
		request: {
			contents: [{ role: "user", parts }],
			generationConfig: { candidateCount: request.count ?? 1, ...(imageConfig ? { imageConfig } : {}) },
		},
		model,
		userAgent: ANTIGRAVITY_ENVELOPE_USER_AGENT,
		requestType: "image_gen",
	};
}

async function parseImageResponse(model: Model<Api>, response: Response): Promise<ImageGenerationResult> {
	const body = (await response.json()) as AntigravityImageResponse;
	const images: GeneratedImage[] = [];
	const texts: string[] = [];
	for (const candidate of body.response?.candidates ?? []) {
		for (const part of candidate.content?.parts ?? []) {
			if (part.text) texts.push(part.text);
			if (part.inlineData?.data && part.inlineData.mimeType) {
				images.push({ data: part.inlineData.data, mimeType: part.inlineData.mimeType });
			}
		}
	}
	const wireUsage = body.response?.usageMetadata;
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
				return googleFetch(`${endpoint}/v1internal:generateContent`, {
					method: "POST",
					headers: antigravityHeaders(credentials.accessToken),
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
	return parseImageResponse(model, response);
}
