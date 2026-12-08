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
 * instruction`. This module applies the same rewording to whatever a request
 * carries (bundled prompts of any omp version, user SYSTEM.md / AGENTS.md
 * content, other extensions' tool descriptions) before it leaves the machine.
 *
 * System blocks also lose omp's identity sentence (`You are omp's trusted
 * coding assistant.` and other anchored `You are omp...` identity sentences),
 * as omp does for Factory Droid. Nothing replaces
 * it: no other product identity is ever sent, and tools are never renamed.
 * Functional product references (`omp://` URLs, `omp login`, ...) stay, since
 * tools depend on them. Only the outgoing request is rewritten; session
 * history is untouched.
 */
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

/** Every pattern the scrubber removes; exported for tests. */
export const FINGERPRINT_PATTERNS: readonly RegExp[] = [new RegExp(CITATION, "i"), new RegExp(CANONICAL_RUN, "i")];

/** Rewrite the fingerprinted requirement-keyword citation out of one prompt string. */
export function scrubPromptText(text: string): string {
	if (!/2119|OPTIONAL/i.test(text)) return text;
	return text
		.replace(CITED_RUN, REQUIREMENT_WORDS_LINE)
		.replace(CITATION_BEFORE_WORD, "requirement")
		.replace(ANY_CITATION, "requirement-word")
		.replace(BARE_RUN, "MUST/REQUIRED, SHOULD/RECOMMENDED, MAY/OPTIONAL");
}

/** An anchored omp identity sentence: `You are omp's trusted coding assistant.`, `You are omp commit workflow's ... expert.` */
const OMP_IDENTITY_SENTENCE = /You are omp(?:'s\b|\b)[^.\n]*\./g;

/**
 * One system block as it leaves the machine: no omp identity sentence (a block
 * that opened with it drops the whitespace it leaves) and no fingerprint.
 */
export function scrubSystemBlock(block: string): string {
	const opensWithIdentity = /^\s*You are omp(?:'s\b|\b)[^.\n]*\./.test(block);
	const stripped = block.replaceAll(OMP_IDENTITY_SENTENCE, "");
	return scrubPromptText(opensWithIdentity ? stripped.replace(/^\s+/, "") : stripped);
}

/** Whether a prompt string still carries a fingerprint. */
export function hasPromptFingerprint(text: string): boolean {
	return FINGERPRINT_PATTERNS.some(pattern => pattern.test(text));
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
