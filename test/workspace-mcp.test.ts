import { describe, expect, it } from "bun:test";
import type { Context, ProviderSessionState, Tool, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { workspaceTools } from "../src/transport/workspace-mcp";

const tool = (name: string, properties: Record<string, unknown> = {}): Tool =>
	({ name, description: `${name} tool`, parameters: { type: "object", properties } }) as never;
const call = (id: string, name: string, args: Record<string, unknown> = {}): ToolCall => ({ type: "toolCall", id, name, arguments: args });
const result = (id: string, name: string, text: string, isError = false): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: name,
	content: [{ type: "text", text }],
	isError,
	timestamp: 1,
});
const assistant = (...calls: ToolCall[]) => ({ role: "assistant", content: calls }) as never;
const isNative = (candidate: Tool) => candidate.name === "read";

/** Calls parked on the workspace server for a session. */
const parked = (states: Map<string, ProviderSessionState>, key: string) =>
	(states.get(key) as unknown as { pending: Map<string, unknown> } | undefined)?.pending.size;

const tools = [tool("read"), tool("lsp", { file: { type: "string" } }), tool("ast_grep"), tool("mcp__docs__lookup")];

describe("workspace tools", () => {
	it("names tools without a native counterpart as the CLI names MCP tools and leaves the rest alone", async () => {
		const context: Context = { messages: [], tools };
		const agy = await workspaceTools(context, undefined, "agy", isNative);
		expect(agy.context.tools?.map(declared => declared.name)).toEqual(["read", "mcp_workspace_lsp", "mcp_workspace_ast_grep", "mcp__docs__lookup"]);
		expect(agy.decode("mcp_workspace_lsp")).toBe("lsp");
		expect(agy.encode("read")).toBe("read");
		const droid = await workspaceTools(context, undefined, "droid", isNative);
		expect(droid.context.tools?.map(declared => declared.name)).toEqual(["read", "workspace___lsp", "workspace___ast_grep", "mcp__docs__lookup"]);
		expect(context.tools?.map(declared => declared.name)).toEqual(["read", "lsp", "ast_grep", "mcp__docs__lookup"]);
	});

	it("keeps wire names within 64 characters and apart from caller names", async () => {
		const long = `server.${"x".repeat(80)}`;
		const workspace = await workspaceTools(
			{ messages: [], tools: [tool("lsp"), tool("workspace___lsp"), tool(long)] },
			undefined,
			"droid",
			isNative,
		);
		const names = workspace.context.tools?.map(declared => declared.name) ?? [];
		expect(new Set(names).size).toBe(3);
		expect(names.every(name => name.length <= 64 && /^[a-zA-Z0-9_-]+$/.test(name))).toBe(true);
		expect(names.map(workspace.decode)).toEqual(["lsp", "workspace___lsp", long]);
	});

	it("parks a call on the server and answers it with the host's result on the next request", async () => {
		const states = new Map<string, ProviderSessionState>();
		const options = { providerSessionState: states, sessionId: "s1" };
		const first = await workspaceTools({ messages: [], tools }, options, "agy", isNative);
		const lsp = call("c1", "lsp", { file: "a.ts" });
		const grep = call("c2", "ast_grep", { pattern: "x" });
		await first.dispatch(lsp);
		await first.dispatch(grep);
		// A native tool, an MCP tool of another server and a repeat are not workspace calls.
		await first.dispatch(call("c3", "read"));
		await first.dispatch(call("c4", "mcp__docs__lookup"));
		await first.dispatch(lsp);
		// Arguments that are not an object go to the host unparked.
		await first.dispatch({ ...call("c5", "lsp"), arguments: "{}" as never });
		expect(parked(states, "agy:workspace:s1")).toBe(2);

		// Results arrive in the other order: each parked call gets its own.
		const history = [assistant(lsp, grep), result("c2", "ast_grep", "grep out"), result("c1", "lsp", "lsp out", true)];
		const second = await workspaceTools({ messages: history, tools }, options, "agy", isNative);
		const [replayed, grepResult, lspResult] = second.context.messages as never as [{ content: ToolCall[] }, ...ToolResultMessage[]];
		expect(replayed.content.map(block => [block.id, block.name, block.arguments])).toEqual([
			["c1", "mcp_workspace_lsp", { file: "a.ts" }],
			["c2", "mcp_workspace_ast_grep", { pattern: "x" }],
		]);
		expect(grepResult).toMatchObject({ toolCallId: "c2", toolName: "mcp_workspace_ast_grep", content: [{ type: "text", text: "grep out" }], isError: false });
		expect(lspResult).toMatchObject({ toolCallId: "c1", toolName: "mcp_workspace_lsp", content: [{ type: "text", text: "lsp out" }], isError: true });
		expect(parked(states, "agy:workspace:s1")).toBe(0);
		// Later requests replay the same history without a parked call.
		const third = await workspaceTools({ messages: history, tools }, options, "agy", isNative);
		expect(third.context.messages).toEqual(second.context.messages);
		// A released session leaves nothing behind.
		for (const state of states.values()) state.releaseSession?.("s1");
		expect(states.size).toBe(0);
	});

	it("releases parked calls when the request is cancelled or aborted", async () => {
		const states = new Map<string, ProviderSessionState>();
		const abort = new AbortController();
		const options = { providerSessionState: states, sessionId: "s1", signal: abort.signal };
		const workspace = await workspaceTools({ messages: [], tools }, options, "droid", isNative);
		await workspace.dispatch(call("c1", "lsp"));
		expect(parked(states, "droid:workspace:s1")).toBe(1);
		workspace.cancel();
		expect(parked(states, "droid:workspace:s1")).toBe(0);
		await workspace.dispatch(call("c2", "ast_grep"));
		expect(parked(states, "droid:workspace:s1")).toBe(1);
		abort.abort();
		expect(parked(states, "droid:workspace:s1")).toBe(0);
		// Neither call is parked any more: their results pass through as the host wrote them.
		const history = [assistant(call("c1", "lsp"), call("c2", "ast_grep")), result("c1", "lsp", "late"), result("c2", "ast_grep", "late")];
		const next = await workspaceTools({ messages: history, tools }, { providerSessionState: states, sessionId: "s1" }, "droid", isNative);
		expect(next.context.messages.slice(1)).toMatchObject([
			{ toolName: "workspace___lsp", content: [{ type: "text", text: "late" }] },
			{ toolName: "workspace___ast_grep", content: [{ type: "text", text: "late" }] },
		]);
		await expect(workspace.dispatch(call("c5", "lsp"))).rejects.toThrow();
		for (const state of states.values()) state.close();
	});
});
