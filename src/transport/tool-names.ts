/**
 * Opt-in agy tool names (`OMP_ANTIGRAVITY_TOOL_NAMES=agy` or `agy-mcp`): omp's
 * tools that have a counterpart among the tools agy 1.6.1 declares (captured on
 * the wire) go out under agy's tool and parameter names, in declarations and
 * replayed calls, and calls coming back are mapped to omp's names. Only the
 * request is rewritten; omp and the session keep omp's names. With `agy-mcp`
 * every other tool goes out as a tool of the local `workspace` MCP server.
 */
import type { Context, Tool } from "@oh-my-pi/pi-ai/types";

/**
 * omp tool -> agy tool of the same role, and omp parameter -> agy parameter.
 * A tool is mapped only when its schema has every listed parameter; agy has no
 * grep, glob, find or fetch tool (it runs those through run_command), and its generate_image takes a Prompt and an ImageName omp's has no match for.
 */
const AGY_TOOLS: Readonly<Record<string, { name: string; params: Readonly<Record<string, string>> }>> = {
	read: { name: "read_file", params: { path: "Path" } },
	bash: { name: "run_command", params: { command: "CommandLine" } },
	write: { name: "write_file", params: { path: "Path", content: "Content" } },
	edit: { name: "edit_file", params: { path: "Path", old_string: "Target", new_string: "Replacement" } },
	web_search: { name: "search_web", params: { query: "query" } },
};

/** Prefix for a caller tool whose own name is the agy name another tool takes. */
const ESCAPE_PREFIX = "omp_";

/** The tool naming OMP_ANTIGRAVITY_TOOL_NAMES asks for; unset or unknown keeps omp's names. */
export function agyToolNameMode(): "agy" | "agy-mcp" | undefined {
	const mode = process.env.OMP_ANTIGRAVITY_TOOL_NAMES;
	return mode === "agy" || mode === "agy-mcp" ? mode : undefined;
}

export interface AgyToolNameCodec {
	/** Caller tool name -> the name Google sees. */
	name(callerName: string): string;
	/** A declared tool's wire parameter schema with agy's parameter names. */
	schema(callerName: string, schema: Record<string, unknown>): Record<string, unknown>;
	/** The conversation with replayed calls and results under the names Google sees. */
	messages(messages: Context["messages"]): Context["messages"];
	/** A call Google returned -> the caller's tool name and arguments; names nobody declared pass through. */
	decode(name: string, args: Record<string, unknown>): { name: string; arguments: Record<string, unknown> };
}

function renameKeys(args: Record<string, unknown>, names: Readonly<Record<string, string>>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(args).map(([key, value]) => [names[key] ?? key, value]));
}

/**
 * The agy tool a caller tool maps to: its name has a counterpart and its wire
 * schema `properties` has every listed parameter, none clashing with an agy
 * parameter name it would be renamed to.
 */
function agyCounterpart(tool: Tool, properties: readonly string[]): (typeof AGY_TOOLS)[string] | undefined {
	const agy = Object.hasOwn(AGY_TOOLS, tool.name) ? AGY_TOOLS[tool.name]! : undefined;
	if (!agy) return undefined;
	const sources = Object.keys(agy.params);
	const clean =
		sources.every(param => properties.includes(param)) &&
		sources.every(param => agy.params[param] === param || !properties.includes(agy.params[param]!));
	return clean ? agy : undefined;
}

/** Whether a caller tool goes out as one of agy's own tools; `propertiesOf` as for `agyToolNameCodec`. */
export function isAgyNativeTool(tool: Tool, propertiesOf: (tool: Tool) => readonly string[]): boolean {
	return agyCounterpart(tool, propertiesOf(tool)) !== undefined;
}

/**
 * Per-request bijection over every tool name the request carries. `propertiesOf`
 * gives a declared tool's wire schema properties. A caller tool named like the
 * agy tool another tool maps to, and any `omp_`-prefixed name over such a name,
 * takes `omp_`, so no two caller names meet on the wire.
 */
export function agyToolNameCodec(context: Context, propertiesOf: (tool: Tool) => readonly string[]): AgyToolNameCodec {
	const mapped = new Map<string, { name: string; params: Readonly<Record<string, string>>; back: Record<string, string> }>();
	for (const tool of context.tools ?? []) {
		const agy = agyCounterpart(tool, propertiesOf(tool));
		if (agy) {
			const back = Object.fromEntries(Object.entries(agy.params).map(([omp, wire]) => [wire, omp]));
			mapped.set(tool.name, { ...agy, back });
		}
	}
	const targets = new Set([...mapped.values()].map(tool => tool.name));
	const escaped = (name: string): boolean =>
		(targets.has(name) && !mapped.has(name)) ||
		(name.startsWith(ESCAPE_PREFIX) && escaped(name.slice(ESCAPE_PREFIX.length)));
	const name = (callerName: string) =>
		mapped.get(callerName)?.name ?? (escaped(callerName) ? ESCAPE_PREFIX + callerName : callerName);

	const names = new Set<string>();
	for (const tool of context.tools ?? []) names.add(tool.name);
	for (const message of context.messages) {
		if (message.role === "toolResult") names.add(message.toolName);
		else if (message.role === "assistant") {
			for (const block of message.content) if (block.type === "toolCall") names.add(block.name);
		}
	}
	const callerNames = new Map<string, string>();
	for (const callerName of names) callerNames.set(name(callerName), callerName);

	return {
		name,
		schema(callerName, schema) {
			const tool = mapped.get(callerName);
			if (!tool || !schema.properties || typeof schema.properties !== "object") return schema;
			return {
				...schema,
				properties: renameKeys(schema.properties as Record<string, unknown>, tool.params),
				...(Array.isArray(schema.required)
					? { required: schema.required.map(param => (typeof param === "string" ? (tool.params[param] ?? param) : param)) }
					: {}),
			};
		},
		messages(messages) {
			return messages.map(message => {
				if (message.role === "toolResult") {
					const wire = name(message.toolName);
					return wire === message.toolName ? message : { ...message, toolName: wire };
				}
				if (message.role !== "assistant" || !message.content.some(block => block.type === "toolCall")) return message;
				return {
					...message,
					content: message.content.map(block => {
						if (block.type !== "toolCall") return block;
						const params = mapped.get(block.name)?.params;
						return { ...block, name: name(block.name), arguments: params ? renameKeys(block.arguments, params) : block.arguments };
					}),
				};
			});
		},
		decode(wireName, args) {
			const callerName = callerNames.get(wireName) ?? wireName;
			const back = mapped.get(callerName)?.back;
			return { name: callerName, arguments: back ? renameKeys(args, back) : args };
		},
	};
}
