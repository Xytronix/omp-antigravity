/**
 * The `workspace` MCP server: a Streamable HTTP endpoint that lives in this
 * process and is reached through the host's MCP client with an in-process
 * fetch, so it opens no port, starts no process and touches no MCP config.
 * It lists the tools one request offers and answers a `tools/call` with
 * whatever the caller's continuation resolves to.
 */
import type { Tool, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { normalizeSchemaForMCP } from "@oh-my-pi/pi-ai/utils/schema/normalize";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema/wire";
import { callMCP } from "@oh-my-pi/pi-coding-agent/mcp/json-rpc";
import { isRecord } from "@oh-my-pi/pi-utils";

const ENDPOINT = "http://workspace.invalid/mcp";
const PROTOCOL_VERSION = "2025-06-18";
/** A parked call ends when its result or cancellation is delivered, not on a transport deadline. */
const UNBOUNDED = new AbortController().signal;

export interface WorkspaceToolDefinition {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}
/** An MCP tool result: the content and error flag of the host's tool result. */
export type Output = Pick<ToolResultMessage, "content" | "isError">;
/** Holds one `tools/call` until its result exists. */
type Park = (tool: Tool, args: Record<string, unknown>) => Promise<Output>;

export class WorkspaceServer {
	readonly #tools: ReadonlyMap<string, Tool>;

	/** `tools` by the name the server lists them under. */
	constructor(tools: ReadonlyMap<string, Tool>) {
		this.#tools = tools;
	}

	/** Answer one JSON-RPC message POSTed to the endpoint. */
	async handle(request: Request, park?: Park): Promise<Response> {
		if (request.method !== "POST") return new Response(null, { status: 405 });
		const message: unknown = await request.json();
		if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
			return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
		}
		const { id } = message;
		if (id === undefined) return new Response(null, { status: 202 });
		const result = (value: unknown) => Response.json({ jsonrpc: "2.0", id, result: value });
		const error = (code: number, text: string) => Response.json({ jsonrpc: "2.0", id, error: { code, message: text } });
		const params = isRecord(message.params) ? message.params : {};
		switch (message.method) {
			case "initialize":
				return result({
					protocolVersion: PROTOCOL_VERSION,
					capabilities: { tools: {} },
					serverInfo: { name: "workspace", version: "1.0.0" },
				});
			case "ping":
				return result({});
			case "tools/list":
				return result({
					tools: Array.from(
						this.#tools,
						([name, tool]): WorkspaceToolDefinition => ({
							name,
							description: tool.description,
							inputSchema: normalizeSchemaForMCP(toolWireSchema(tool)) as Record<string, unknown>,
						}),
					),
				});
			case "tools/call": {
				const tool = typeof params.name === "string" ? this.#tools.get(params.name) : undefined;
				const args = params.arguments ?? {};
				if (!tool) return error(-32602, "Unknown tool");
				if (!park || !isRecord(args)) return error(-32602, "Invalid arguments");
				return result(await park(tool, args));
			}
			default:
				return error(-32601, "Method not found");
		}
	}

	async #request(method: string, params: Record<string, unknown>, signal: AbortSignal, park?: Park): Promise<unknown> {
		const reply = await callMCP(ENDPOINT, method, params, {
			signal,
			// `callMCP` passes the endpoint URL it was given.
			fetch: (input, init) => this.handle(new Request(input as string, init), park),
		});
		if (reply.error) throw new Error(`workspace MCP server: ${reply.error.message}`);
		return reply.result;
	}

	/** The MCP handshake and `tools/list`, as a client connecting to the server runs them. */
	async discover(signal: AbortSignal): Promise<WorkspaceToolDefinition[]> {
		await this.#request(
			"initialize",
			{ protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "workspace-client", version: "1.0.0" } },
			signal,
		);
		await this.handle(
			new Request(ENDPOINT, {
				method: "POST",
				body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
			}),
		);
		const listed = await this.#request("tools/list", {}, signal);
		return isRecord(listed) && Array.isArray(listed.tools) ? (listed.tools as WorkspaceToolDefinition[]) : [];
	}

	/** `tools/call`: resolves with the server's reply, which waits on `park`. */
	async call(name: string, args: Record<string, unknown>, park: Park): Promise<Output> {
		return (await this.#request("tools/call", { name, arguments: args }, UNBOUNDED, park)) as Output;
	}
}
