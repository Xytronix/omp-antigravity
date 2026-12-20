/**
 * Prompt hygiene for Cloud Code Assist.
 *
 * Cloud Code Assist answers a prompt that cites RFC 2119 next to the six
 * canonical requirement keywords with a bare 429 `RESOURCE_EXHAUSTED`
 * (omp issue #18706): `RFC 2119: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY,
 * OPTIONAL.`, and after the September reword `RFC 2119 keywords: ...` and
 * `RFC 2119 applies to ...`. These are replaced with
 * a plain "Requirement words" definition and reword the compression prompt's
 * `The RFC 2119 word IS the instruction` to `The requirement word IS the
 * instruction`. Older omp prompts also carry `Read xd://<tool> for full docs +
 * JSON schema before first use.`, which alone draws the same bare 429
 * (CLIProxyAPI issue #7562); it becomes `Consult the tool documentation and
 * JSON schema before first use.`. This module applies the same rewording to
 * whatever a request carries (bundled prompts of any omp version, user
 * SYSTEM.md / AGENTS.md content, other extensions' tool descriptions) before
 * it leaves the machine.
 *
 * System blocks also lose omp's identity sentence (`You are omp's trusted
 * coding assistant.` and other anchored `You are omp...` identity sentences),
 * as omp does for Factory Droid. Nothing replaces
 * it: no other product identity is ever sent, and tools are never renamed.
 * Functional product references (`omp://` URLs, `omp login`, ...) stay, since
 * tools depend on them. Conversation text gets the fingerprint rewrite too
 * (see {@link scrubMessages}). Only the outgoing request is rewritten; session
 * history is untouched.
 */
import type { Context } from "@oh-my-pi/pi-ai/types";
import requirementWordsLine from "../prompts/requirement-words.md" with { type: "text" };

/** Neutral definition that replaces a cited keyword run. */
export const REQUIREMENT_WORDS_LINE = requirementWordsLine.trim();

const CANONICAL_RUN = String.raw`MUST,\s*REQUIRED,\s*SHOULD,\s*RECOMMENDED,\s*MAY,\s*(?:and\s+|or\s+)?OPTIONAL`;
const CITATION = String.raw`RFC[\s-]*2119`;

/** A citation followed by the canonical run, in each historical shape (`RFC 2119:`, `RFC 2119 keywords:`, `RFC 2119 applies to`). */
const CITED_RUN = new RegExp(
	String.raw`${CITATION}(?:\s+(?:keywords?|key\s+words|terms?|applies\s+to))?\s*:?\s*${CANONICAL_RUN}\.?`,
	"gi",
);
/** `RFC 2119 word(s)` / `RFC 2119 keyword(s)`: the citation qualifies a noun. */
const CITATION_BEFORE_WORD = new RegExp(String.raw`${CITATION}(?=\s+(?:key\s*)?words?\b)`, "gi");
const ANY_CITATION = new RegExp(CITATION, "gi");
const BARE_RUN = new RegExp(CANONICAL_RUN, "gi");
/** The tool-docs sentence of older omp prompts, with any `xd://` token. */
const TOOL_DOCS_CORE = String.raw`xd://\S+\s+for\s+full\s+docs\s*\+\s*JSON\s+schema\s+before\s+first\s+use`;
const TOOL_DOCS_SENTENCE = new RegExp(String.raw`Read\s+${TOOL_DOCS_CORE}\.?`, "gi");
const TOOL_DOCS_LINE = "Consult the tool documentation and JSON schema before first use.";

/** An omp identity sentence: `You are omp's trusted coding assistant.`, `You are omp commit workflow's ... expert.` */
const IDENTITY_SENTENCE = String.raw`You are omp(?:'s\b|\b)[^.\n]*\.`;
const OMP_IDENTITY_SENTENCE = new RegExp(IDENTITY_SENTENCE, "g");
const OPENING_IDENTITY_SENTENCE = new RegExp(String.raw`^\s*${IDENTITY_SENTENCE}`);

/**
 * Every pattern the scrubber removes; exported for tests. The identity
 * sentence is removed from system blocks only ({@link scrubSystemBlock}).
 */
export const FINGERPRINT_PATTERNS: readonly RegExp[] = [
	new RegExp(CITATION, "i"),
	new RegExp(CANONICAL_RUN, "i"),
	new RegExp(TOOL_DOCS_CORE, "i"),
	new RegExp(IDENTITY_SENTENCE),
];

/** Rewrite the fingerprinted requirement-keyword citation and tool-docs sentence out of one prompt string. */
export function scrubPromptText(text: string): string {
	if (!/2119|OPTIONAL|xd:\/\//i.test(text)) return text;
	return text
		.replace(TOOL_DOCS_SENTENCE, TOOL_DOCS_LINE)
		.replace(CITED_RUN, REQUIREMENT_WORDS_LINE)
		.replace(CITATION_BEFORE_WORD, "requirement")
		.replace(ANY_CITATION, "requirement-word")
		.replace(BARE_RUN, "MUST/REQUIRED, SHOULD/RECOMMENDED, MAY/OPTIONAL");
}

/**
 * One system block as it leaves the machine: no omp identity sentence (a block
 * that opened with it drops the whitespace it leaves) and no fingerprint.
 */
export function scrubSystemBlock(block: string): string {
	const opensWithIdentity = OPENING_IDENTITY_SENTENCE.test(block);
	const stripped = block.replaceAll(OMP_IDENTITY_SENTENCE, "");
	return scrubPromptText(opensWithIdentity ? stripped.replace(/^\s+/, "") : stripped);
}

type Message = Context["messages"][number];

function scrubTextParts<T extends { type: string }>(parts: readonly T[], skip?: (part: T) => boolean): readonly T[] {
	let changed = false;
	const out = parts.map(part => {
		if (part.type !== "text" || !("text" in part) || typeof part.text !== "string" || skip?.(part)) return part;
		const text = scrubPromptText(part.text);
		if (text === part.text) return part;
		changed = true;
		return { ...part, text };
	});
	return changed ? out : parts;
}

/**
 * Conversation history as it leaves the machine: the fingerprint wording
 * (not the identity strip) is removed from the text of user messages, tool
 * results, and unsigned assistant text. Tool calls (names and arguments),
 * thinking, and signed assistant text are sent as they are. Copy-on-write:
 * the caller's messages, and so the stored session, are never modified.
 */
export function scrubMessages(messages: Context["messages"]): Context["messages"] {
	let changed = false;
	const out = messages.map((message): Message => {
		let next: Message = message;
		if (message.role === "assistant") {
			const content = scrubTextParts(message.content, part => "textSignature" in part && Boolean(part.textSignature));
			if (content !== message.content) next = { ...message, content: content as typeof message.content };
		} else if (typeof message.content === "string") {
			const content = scrubPromptText(message.content);
			if (content !== message.content) next = { ...message, content } as Message;
		} else if (Array.isArray(message.content)) {
			const content = scrubTextParts(message.content as readonly { type: string }[]);
			if (content !== message.content) next = { ...message, content } as Message;
		}
		if (next !== message) changed = true;
		return next;
	});
	return changed ? out : messages;
}

/** Scrub every `description` string in a tool declaration, its parameter schema included. */
export function scrubDescriptions<T>(value: T): T {
	if (Array.isArray(value)) return value.map(item => scrubDescriptions(item)) as T;
	if (!value || typeof value !== "object") return value;
	let changed = false;
	const out: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		const next =
			key === "description" && typeof entry === "string"
				? scrubPromptText(entry)
				: typeof entry === "object" && entry !== null
					? scrubDescriptions(entry)
					: entry;
		if (next !== entry) changed = true;
		out[key] = next;
	}
	return changed ? (out as T) : value;
}
