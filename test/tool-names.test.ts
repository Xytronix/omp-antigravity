import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { PROVIDER_API, PROVIDER_ID } from "../src/constants";
import { setGoogleFetchForTesting } from "../src/google-http";
import { streamSimpleAntigravity } from "../src/transport/stream-simple";
import { antigravityModel, apiKey, recordGoogleRequests, sseResponse, useTempStateDir, withEnv } from "./helpers";

beforeAll(() => {
	useTempStateDir();
});
afterEach(() => {
	setGoogleFetchForTesting(undefined);
});

const schema = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required }) as never;
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

const context: Context = {
	tools: [
		{ name: "read", description: "Read", parameters: schema({ path: { type: "string" } }, ["path"]) },
		{ name: "bash", description: "Run", parameters: schema({ command: { type: "string" }, timeout: { type: "number" } }, ["command"]) },
		{ name: "edit", description: "Edit", parameters: schema({ input: { type: "string" } }, ["input"]) },
		{ name: "grep", description: "Search", parameters: schema({ pattern: { type: "string" } }, ["pattern"]) },
		// Another extension's tool that happens to carry agy's name for read.
		{ name: "read_file", description: "Read a file", parameters: schema({ path: { type: "string" } }, ["path"]) },
	],
	messages: [
		{ role: "user", content: "look", timestamp: 1 },
		{
			role: "assistant",
			api: PROVIDER_API,
			provider: PROVIDER_ID,
			model: "gemini-3.1-pro",
			content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } }],
			usage,
			stopReason: "toolUse",
			timestamp: 2,
		},
		{ role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "a" }], isError: false, timestamp: 3 },
	] as never,
};

/** Google answers with one call per name. */
const calling = (calls: [string, Record<string, unknown>][]) =>
	sseResponse([
		{
			response: {
				candidates: [{ content: { role: "model", parts: calls.map(([name, args]) => ({ functionCall: { name, args } })) }, finishReason: "STOP" }],
				usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
			},
		},
	]);

async function send(reply: [string, Record<string, unknown>][]) {
	const { calls } = recordGoogleRequests(() => calling(reply));
	const result = await streamSimpleAntigravity(antigravityModel("gemini-3.1-pro"), context, { apiKey: apiKey(), reasoning: "low" as never }).result();
	const body = calls[0]!.body as Record<string, any>;
	const parts = body.request.contents.flatMap((content: { parts: Record<string, any>[] }) => content.parts);
	return {
		declarations: body.request.tools[0].functionDeclarations as { name: string; parameters: { properties: object; required: string[] } }[],
		replayedCall: parts.find((part: Record<string, any>) => part.functionCall).functionCall,
		replayedResult: parts.find((part: Record<string, any>) => part.functionResponse).functionResponse.name,
		toolCalls: result.content.filter(block => block.type === "toolCall").map(block => [block.name, block.arguments]),
	};
}

describe("agy tool names", () => {
	it("are off by default: omp's names go out and come back as they are", async () => {
		const sent = await send([["read", { path: "b.ts" }]]);
		expect(sent.declarations.map(tool => tool.name)).toEqual(["read", "bash", "edit", "grep", "read_file"]);
		expect(sent.replayedCall).toMatchObject({ name: "read", args: { path: "a.ts" } });
		expect(sent.replayedResult).toBe("read");
		expect(sent.toolCalls).toEqual([["read", { path: "b.ts" }]]);
	});

	it("with OMP_ANTIGRAVITY_TOOL_NAMES=agy, send agy's tool and parameter names and map calls back to omp's", async () => {
		const sent = await withEnv({ OMP_ANTIGRAVITY_TOOL_NAMES: "agy" }, () =>
			send([
				["read_file", { Path: "b.ts" }],
				["run_command", { CommandLine: "ls", timeout: 5 }],
				["omp_read_file", { path: "c.ts" }],
				["grep", { pattern: "x" }],
				["edit", { input: "y" }],
			]),
		);
		// edit has no clean agy counterpart (its schema is not path/old_string/new_string), grep has none at all;
		// the other extension's `read_file` steps aside for omp's read.
		expect(sent.declarations.map(tool => tool.name)).toEqual(["read_file", "run_command", "edit", "grep", "omp_read_file"]);
		expect(Object.keys(sent.declarations[0]!.parameters.properties)).toEqual(["Path"]);
		expect(sent.declarations[0]!.parameters.required).toEqual(["Path"]);
		expect(Object.keys(sent.declarations[1]!.parameters.properties)).toEqual(["CommandLine", "timeout"]);
		expect(Object.keys(sent.declarations[4]!.parameters.properties)).toEqual(["path"]);
		expect(sent.replayedCall).toMatchObject({ name: "read_file", args: { Path: "a.ts" } });
		expect(sent.replayedResult).toBe("read_file");
		expect(sent.toolCalls).toEqual([
			["read", { path: "b.ts" }],
			["bash", { command: "ls", timeout: 5 }],
			["read_file", { path: "c.ts" }],
			["grep", { pattern: "x" }],
			["edit", { input: "y" }],
		]);
	});
});
