import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { AssistantMessageEvent, Context, ProviderSessionState, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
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

describe("agy-mcp tool names", () => {
	const mcpContext: Context = {
		...context,
		tools: [
			...context.tools!,
			// A tool of an MCP server the user configured keeps its own name.
			{ name: "mcp__docs__lookup", description: "Look up docs", parameters: schema({ q: { type: "string" } }, ["q"]) },
		],
	};
	const model = antigravityModel("gemini-3.1-pro");
	const replyParts = [
		{ functionCall: { id: "c-read", name: "read_file", args: { Path: "b.ts" } }, thoughtSignature: "c3R1Yg==" },
		{ functionCall: { id: "c-bash", name: "run_command", args: { CommandLine: "ls", timeout: 5 } } },
		{ functionCall: { id: "c-file", name: "mcp_workspace_read_file", args: { path: "c.ts" } } },
		{ functionCall: { id: "c-grep", name: "mcp_workspace_grep", args: { pattern: "x", paths: ["src", "test"] } } },
		{ functionCall: { id: "c-docs", name: "mcp__docs__lookup", args: { q: "y" } } },
	];
	const reply = (parts: unknown[], finishReason = "STOP") =>
		sseResponse([
			{
				response: {
					candidates: [{ content: { role: "model", parts }, finishReason }],
					usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
				},
			},
		]);
	const wireParts = (body: unknown): Record<string, any>[] =>
		(body as Record<string, any>).request.contents.flatMap((content: { parts: Record<string, any>[] }) => content.parts);

	async function withWorkspace(run: (options: Record<string, unknown>) => Promise<void>): Promise<void> {
		const state = new Map<string, ProviderSessionState>();
		try {
			await withEnv({ OMP_ANTIGRAVITY_TOOL_NAMES: "agy-mcp" }, () =>
				run({ apiKey: apiKey(), reasoning: "low", sessionId: "agy-mcp", providerSessionState: state }),
			);
		} finally {
			for (const entry of state.values()) entry.close();
		}
	}

	it("send agy's own tools under agy's names, the others as workspace MCP tools, and hand omp every call under its name", async () => {
		await withWorkspace(async options => {
			const before = structuredClone(mcpContext);
			const { calls } = recordGoogleRequests(index => reply(index === 0 ? replyParts : [{ text: "done" }]));
			const events: AssistantMessageEvent[] = [];
			const stream = streamSimpleAntigravity(model, mcpContext, options as never);
			for await (const event of stream) events.push(event);
			const first = await stream.result();
			expect(mcpContext).toEqual(before);

			const declarations = (calls[0]!.body as Record<string, any>).request.tools[0].functionDeclarations as { name: string; parameters: { properties: object } }[];
			expect(declarations.map(tool => tool.name).sort()).toEqual(
				["read_file", "run_command", "mcp_workspace_edit", "mcp_workspace_grep", "mcp_workspace_read_file", "mcp__docs__lookup"].sort(),
			);
			expect(Object.keys(declarations.find(tool => tool.name === "read_file")!.parameters.properties)).toEqual(["Path"]);
			expect(Object.keys(declarations.find(tool => tool.name === "mcp_workspace_read_file")!.parameters.properties)).toEqual(["path"]);
			// The other extension's `read_file` takes the workspace name, never an `omp_` alias.
			expect(declarations.some(tool => tool.name.startsWith("omp_"))).toBe(false);
			expect(wireParts(calls[0]!.body).find(part => part.functionCall)!.functionCall).toMatchObject({ name: "read_file", args: { Path: "a.ts" } });

			const expected = [
				["c-read", "read", { path: "b.ts" }],
				["c-bash", "bash", { command: "ls", timeout: 5 }],
				["c-file", "read_file", { path: "c.ts" }],
				["c-grep", "grep", { pattern: "x", paths: ["src", "test"] }],
				["c-docs", "mcp__docs__lookup", { q: "y" }],
			];
			const ended = events.flatMap(event => (event.type === "toolcall_end" ? [event.toolCall] : []));
			expect(ended.map(call => [call.id, call.name, call.arguments])).toEqual(expected);
			const toolCalls = first.content.filter((block): block is ToolCall => block.type === "toolCall");
			expect(toolCalls.map(call => [call.id, call.name, call.arguments])).toEqual(expected);
			expect(toolCalls[0]!.thoughtSignature).toBe("c3R1Yg==");
			expect(first.stopReason).toBe("toolUse");

			// omp runs the calls and the next request, on the same session state, replays them with their results.
			const results: ToolResultMessage[] = toolCalls.map(call => ({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: `${call.name} ran` }],
				isError: false,
				timestamp: 5,
			}));
			const followUp: Context = { ...mcpContext, messages: [...mcpContext.messages, first, ...results] };
			const second = await streamSimpleAntigravity(model, followUp, options as never).result();
			expect(second.stopReason).toBe("stop");
			const parts = wireParts(calls[1]!.body);
			expect(parts.filter(part => part.functionCall).map(part => [part.functionCall.id, part.functionCall.name, part.functionCall.args])).toEqual([
				["call-1", "read_file", { Path: "a.ts" }],
				...replyParts.map(part => [part.functionCall.id, part.functionCall.name, part.functionCall.args]),
			]);
			expect(parts.find(part => part.functionCall?.id === "c-read")!.thoughtSignature).toBe("c3R1Yg==");
			expect(parts.filter(part => part.functionResponse).map(part => [part.functionResponse.id, part.functionResponse.name])).toEqual([
				["call-1", "read_file"],
				...replyParts.map(part => [part.functionCall.id, part.functionCall.name]),
			]);
		});
	});

	it("force a named tool under the name Google sees", async () => {
		await withWorkspace(async options => {
			const { calls } = recordGoogleRequests(() => reply([{ text: "done" }]));
			for (const name of ["grep", "read", "mcp__docs__lookup"]) {
				await streamSimpleAntigravity(model, mcpContext, { ...options, toolChoice: { type: "tool", name } } as never).result();
			}
			expect(calls.map(call => (call.body as Record<string, any>).request.toolConfig?.functionCallingConfig.allowedFunctionNames)).toEqual([
				["mcp_workspace_grep"],
				["read_file"],
				["mcp__docs__lookup"],
			]);
		});
	});

	it("end with an error when the stream fails after a workspace call", async () => {
		await withWorkspace(async options => {
			recordGoogleRequests(() => reply([replyParts[3]], "MALFORMED_FUNCTION_CALL"));
			const result = await streamSimpleAntigravity(model, mcpContext, options as never).result();
			expect(result.stopReason).toBe("error");
			const session = (options.providerSessionState as Map<string, { pending: Map<string, unknown> }>).get("agy:workspace:agy-mcp");
			expect(session?.pending.size).toBe(0);
		});
	});
});
