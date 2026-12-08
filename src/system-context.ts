/**
 * Oversized system instructions.
 *
 * Cloud Code Assist answers a large `systemInstruction` with the same bare 429
 * it gives fingerprinted prompts (CLIProxyAPI issue #8744: about 20k
 * characters pass, 40k and 55k are refused), while the same text sent in a
 * user turn passes. Past the limit, the request copy moves whole context
 * sections out of the system instruction into a text part at the start of the
 * first user turn. Session history is never modified.
 *
 * Movable, taken from the end until the system instruction fits:
 * - system blocks appended after omp's `<project-context>` block (memory,
 *   extension and other session blocks), each wrapped in `<system-context>`;
 * - the `<project-context>` section: workstation, context files (AGENTS.md
 *   and similar), directory rules, workspace tree and roots, active repo;
 * - the `<skills>` list.
 * omp's own instructions, tool rules (including the tool guidance blocks
 * between the first block and the project block), and the `<critical>`
 * block stay in the system instruction. Sections move whole, keeping their
 * own tags. When moving every movable section still leaves the system
 * instruction over the limit, nothing moves.
 *
 * The result depends only on the system prompt, so every request of a session
 * carries the same moved block at the same place.
 */
import type { Content } from "@oh-my-pi/pi-ai/providers/google-shared";
import { logger } from "@oh-my-pi/pi-utils";

/** System instruction size (characters) above which context sections move. */
export const DEFAULT_SYSTEM_PROMPT_LIMIT = 30_000;

/** Limit from `OMP_ANTIGRAVITY_SYSTEM_PROMPT_LIMIT` (`0` turns the move off); invalid values fall back to the default. */
export function configuredSystemPromptLimit(): number {
	const raw = process.env.OMP_ANTIGRAVITY_SYSTEM_PROMPT_LIMIT;
	if (raw === undefined || raw.trim() === "") return DEFAULT_SYSTEM_PROMPT_LIMIT;
	const limit = Number(raw);
	if (!Number.isFinite(limit) || limit < 0) return DEFAULT_SYSTEM_PROMPT_LIMIT;
	return Math.floor(limit);
}

/** A whole tagged context section on its own lines. */
const MOVABLE_SECTION = /^<(project-context|skills)>$[\s\S]*?^<\/\1>$/gm;
const PROJECT_CONTEXT = /^<project-context>$/m;
const APPENDED_BLOCK_TAG = "system-context";

interface Section {
	block: number;
	start: number;
	end: number;
	/** The text as it appears in the user turn. */
	text: string;
}

export interface SystemContextMove {
	/** The system blocks left after the move. */
	systemBlocks: string[];
	/** The request contents with the moved block at the start of the first user turn. */
	contents: Content[];
	sizeBefore: number;
	sizeAfter: number;
	movedSize: number;
	limit: number;
}

const totalSize = (blocks: readonly string[]) => blocks.reduce((sum, block) => sum + block.length, 0);

/** Movable sections, last first. */
function movableSections(blocks: readonly string[]): Section[] {
	const projectBlock = blocks.findIndex(block => PROJECT_CONTEXT.test(block));
	const sections: Section[] = [];
	for (let block = blocks.length - 1; block >= 0; block--) {
		const text = blocks[block]!;
		if (projectBlock >= 0 && block > projectBlock) {
			sections.push({ block, start: 0, end: text.length, text: `<${APPENDED_BLOCK_TAG}>\n${text}\n</${APPENDED_BLOCK_TAG}>` });
			continue;
		}
		const matches = [...text.matchAll(MOVABLE_SECTION)];
		for (const match of matches.reverse()) {
			sections.push({ block, start: match.index, end: match.index + match[0].length, text: match[0] });
		}
	}
	return sections;
}

/** The blocks without the given sections; a cut closes up to one blank line, and an emptied block is dropped. */
function withoutSections(blocks: readonly string[], sections: readonly Section[]): string[] {
	const out = [...blocks];
	// Last first, so earlier offsets in the same block stay valid.
	const ordered = [...sections].sort((a, b) => b.block - a.block || b.start - a.start);
	for (const { block, start, end } of ordered) {
		const text = out[block]!;
		const before = text.slice(0, start).trimEnd();
		const after = text.slice(end).trimStart();
		out[block] = before && after ? `${before}\n\n${after}` : before || after;
	}
	return out.filter(block => block.trim().length > 0);
}

/** Index of the first user turn that is the user's own (not tool results). */
function firstUserTurn(contents: readonly Content[]): number {
	return contents.findIndex(
		content => content.role === "user" && !(content.parts ?? []).some(part => part.functionResponse !== undefined),
	);
}

/**
 * Move context sections out of an oversized system instruction into the first
 * user turn. `undefined` when the instruction is within the limit, the limit
 * is off, no user turn exists, or moving every movable section would not
 * bring it under the limit.
 */
export function moveOversizedSystemContext(
	systemBlocks: readonly string[],
	contents: readonly Content[],
	limit = configuredSystemPromptLimit(),
): SystemContextMove | undefined {
	if (limit <= 0) return undefined;
	const sizeBefore = totalSize(systemBlocks);
	if (sizeBefore <= limit) return undefined;
	const turn = firstUserTurn(contents);
	if (turn < 0) return undefined;
	const sections = movableSections(systemBlocks);
	for (let count = 1; count <= sections.length; count++) {
		const moved = sections.slice(0, count);
		const remaining = withoutSections(systemBlocks, moved);
		const sizeAfter = totalSize(remaining);
		if (sizeAfter > limit) continue;
		const text = moved
			.sort((a, b) => a.block - b.block || a.start - b.start)
			.map(section => section.text)
			.join("\n\n");
		const target = contents[turn]!;
		const parts = target.parts ?? [];
		const present = parts.some(part => typeof part.text === "string" && part.text.includes(text));
		const out = [...contents];
		if (!present) out[turn] = { ...target, parts: [{ text }, ...parts] };
		return { systemBlocks: remaining, contents: out, sizeBefore, sizeAfter, movedSize: text.length, limit };
	}
	return undefined;
}

const reportedSessions = new Set<string>();

/** One info line per session; sizes only. */
export function reportSystemContextMove(sessionKey: string, move: SystemContextMove): void {
	if (reportedSessions.has(sessionKey)) return;
	reportedSessions.add(sessionKey);
	logger.info(
		`omp-antigravity: system instruction of ${move.sizeBefore} chars is over the ${move.limit}-char limit; moved ${move.movedSize} chars of context to the first user turn (${move.sizeAfter} chars left)`,
	);
}
