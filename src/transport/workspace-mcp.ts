/**
 * Tools without a counterpart in the vendor CLI go out as tools of one MCP
 * server named `workspace`, under the name the CLI gives an MCP tool. A call
 * to one is sent to that server (`workspace-server.ts`) and parks there: the
 * host approves and runs the original tool as it always does, and the next
 * request hands the tool's result back as the MCP reply. Nothing is run here.
 */
import type { Context, ProviderSessionState, Tool, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import type { Output, WorkspaceServer } from "./workspace-server";

export interface WorkspaceTools {
	/** The request's context with workspace tools, replayed calls and results under their wire names. */
	context: Context;
	/** Caller tool name -> wire name; other names pass through. */
	encode(name: string): string;
	/** Wire name of an active workspace tool -> caller tool name; other names pass through. */
	decode(name: string): string;
	/** Send a complete call to a workspace tool to the MCP server; resolves once the server holds it. */
	dispatch(call: ToolCall): Promise<void>;
	/** Answer this request's parked calls as cancelled. */
	cancel(): void;
}

type Options = { providerSessionState?: Map<string, ProviderSessionState>; sessionId?: string; signal?: AbortSignal };
type Pending = { name: string; reply: Promise<Output>; finish(value: Output): void; cancel(): void };

/** Sessions of hosts that pass a session id but no provider state map; an entry lives while it has parked calls. */
const standalone = new Map<string, ProviderSessionState>();
const CANCELLED: Output = { isError: true, content: [{ type: "text", text: "Tool call cancelled" }] };
/** A parked call the host never answers is released after this long. */
const PARK_LIMIT_MS = 30 * 60_000;

class Session implements ProviderSessionState {
	readonly pending = new Map<string, Pending>();
	/** Caller name -> wire name, kept so replayed history keeps the names it was sent under. */
	readonly aliases = new Map<string, string>();
	catalog?: { server: WorkspaceServer; tools: Map<string, Tool>; definitions: Tool[] };
	constructor(
		private readonly id: string,
		private readonly forget: () => void,
	) {}

	releaseSession(id: string): void {
		if (id === this.id) this.close();
	}

	close(): void {
		for (const pending of [...this.pending.values()]) pending.cancel();
		this.catalog = undefined;
		this.aliases.clear();
		this.forget();
	}
}

/** `prefix + name` when the provider accepts it, else a capped form no caller name equals. */
function wireName(prefix: string, name: string, reserved: Set<string>): string {
	const plain = prefix + name;
	if (plain.length <= 64 && /^[a-zA-Z0-9_-]+$/.test(plain) && !reserved.has(plain)) return plain;
	const base = plain.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 51);
	for (let salt = 0; ; salt++) {
		const candidate = `${base}_${Bun.SHA256.hash(`${salt}:${name}`, "hex").slice(0, 12)}`;
		if (!reserved.has(candidate)) return candidate;
	}
}

/**
 * `native` says which tools the provider's own codec sends as the CLI's
 * built-in tools. Tools that already belong to an MCP server, provider-hosted
 * tools and custom-format tools keep their names.
 */
export async function workspaceTools(
	context: Context,
	options: Options | undefined,
	provider: "agy" | "droid",
	native: (tool: Tool) => boolean,
): Promise<WorkspaceTools> {
	const signal = options?.signal ?? new AbortController().signal;
	signal.throwIfAborted();
	const id = options?.sessionId ?? "";
	const key = `${provider}:workspace:${id}`;
	const states = options?.providerSessionState ?? (id ? standalone : undefined);
	const session = (states?.get(key) as Session | undefined) ?? new Session(id, () => states?.delete(key));
	if (states && states !== standalone) states.set(key, session);

	// agy registers an eager MCP tool as `mcp_<server>_<tool>`, droid as `<server>___<tool>`.
	const prefix = provider === "agy" ? "mcp_workspace_" : "workspace___";
	const active = new Set(context.tools?.map(tool => tool.name));
	const reserved = new Set(active);
	for (const tool of context.inactiveTools ?? []) reserved.add(tool.name);
	const callerNames = new Map<string, string>();
	const extras = new Map<string, Tool>();
	const register = (tool: Tool, enabled: boolean) => {
		const kept =
			tool.name.startsWith("mcp__") ||
			("mcpServerName" in tool && tool.mcpServerName) ||
			("native" in tool && tool.native) ||
			tool.customFormat ||
			native(tool);
		if (kept) {
			session.aliases.delete(tool.name);
			return;
		}
		const previous = session.aliases.get(tool.name);
		const wire = previous && !reserved.has(previous) ? previous : wireName(prefix, tool.name, reserved);
		reserved.add(wire);
		session.aliases.set(tool.name, wire);
		if (enabled) {
			callerNames.set(wire, tool.name);
			extras.set(wire.slice(prefix.length), tool);
		}
	};
	for (const tool of context.tools ?? []) register(tool, true);
	for (const tool of context.inactiveTools ?? []) if (!active.has(tool.name)) register(tool, false);
	const encode = (name: string) => session.aliases.get(name) ?? name;
	const decode = (name: string) => callerNames.get(name) ?? name;

	// The server lists the request's active workspace tools; a list that still
	// matches the last request's is reused.
	let catalog = session.catalog;
	const stale =
		!catalog ||
		catalog.tools.size !== extras.size ||
		[...extras].some(([name, tool]) => {
			const listed = catalog?.tools.get(name);
			return listed?.parameters !== tool.parameters || listed.description !== tool.description;
		});
	if (extras.size > 0 && stale) {
		// Loaded on first use: the server imports host modules the default mode never needs.
		const { WorkspaceServer } = await import("./workspace-server");
		const server = new WorkspaceServer(extras);
		const definitions = (await server.discover(signal)).map(listed => ({
			...(extras.get(listed.name) as Tool),
			name: prefix + listed.name,
			description: listed.description,
			parameters: listed.inputSchema as Tool["parameters"],
		}));
		catalog = session.catalog = { server, tools: extras, definitions };
	}
	const definitions = new Map(extras.size > 0 ? catalog?.definitions.map(tool => [tool.name, tool]) : []);

	const messages: Context["messages"] = [];
	for (const message of context.messages) {
		if (message.role === "toolResult") {
			let result: ToolResultMessage = message;
			const pending = session.pending.get(message.toolCallId);
			if (pending?.name === message.toolName) {
				// The host's result answers the parked MCP call; what the server replies is what the model reads.
				pending.finish({ content: message.content, isError: message.isError });
				const reply = await pending.reply.catch(() => undefined);
				if (reply) result = { ...message, content: reply.content, isError: reply.isError === true };
			}
			const name = encode(message.toolName);
			messages.push(name === result.toolName ? result : { ...result, toolName: name });
		} else if (
			message.role === "assistant" &&
			message.content.some(block => block.type === "toolCall" && session.aliases.has(block.name))
		) {
			messages.push({
				...message,
				content: message.content.map(block =>
					block.type === "toolCall" ? { ...block, name: encode(block.name) } : block,
				),
			});
		} else {
			messages.push(message);
		}
	}

	const dispatched = new Set<string>();
	const owned = new Set<Pending>();
	return {
		context: {
			...context,
			messages,
			tools: context.tools?.map(tool => definitions.get(encode(tool.name)) ?? tool),
			inactiveTools: context.inactiveTools?.map(tool => {
				const name = encode(tool.name);
				return name === tool.name ? tool : { ...tool, name };
			}),
		},
		encode,
		decode,
		async dispatch(call) {
			const wire = session.aliases.get(call.name);
			if (!wire || !callerNames.has(wire) || !catalog || dispatched.has(call.id)) return;
			// Arguments that are not an object are left to the host, which answers them as a tool error.
			if (typeof call.arguments !== "object" || call.arguments === null || Array.isArray(call.arguments)) return;
			signal.throwIfAborted();
			dispatched.add(call.id);
			session.pending.get(call.id)?.cancel();
			const accepted = Promise.withResolvers<void>();
			const output = Promise.withResolvers<Output>();
			const reply = catalog.server.call(wire.slice(prefix.length), call.arguments, () => {
				accepted.resolve();
				return output.promise;
			});
			// A call the server refuses must not reach the host as an executable call.
			reply.catch(accepted.reject);
			const pending: Pending = {
				name: call.name,
				reply,
				finish(value) {
					if (!owned.delete(pending)) return;
					clearTimeout(expiry);
					signal.removeEventListener("abort", pending.cancel);
					session.pending.delete(call.id);
					if (session.pending.size === 0 && states === standalone) states.delete(key);
					output.resolve(value);
				},
				cancel: () => pending.finish(CANCELLED),
			};
			const expiry = setTimeout(pending.cancel, PARK_LIMIT_MS);
			expiry.unref();
			owned.add(pending);
			session.pending.set(call.id, pending);
			if (states === standalone) states.set(key, session);
			signal.addEventListener("abort", pending.cancel, { once: true });
			await accepted.promise;
		},
		cancel() {
			for (const pending of [...owned]) pending.cancel();
		},
	};
}
