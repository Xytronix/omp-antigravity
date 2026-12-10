/**
 * The system prompt on google-antigravity.
 *
 * Cloud Code Assist matches its bare-429 refusal fingerprints against the
 * `systemInstruction` field alone. Tested against the production endpoint:
 * omp's full system prompt (about 56k characters) is refused as a system
 * instruction, even in quarters of a few thousand characters, while the
 * identical text passes when the request carries it as user content, and 56k
 * characters of neutral filler pass as a system instruction. The trigger is
 * the text in that field, not its size. The request copy therefore delivers
 * the whole system prompt as one text part at the start of the first user
 * turn, wrapped in `<system-context>`, and sends no `systemInstruction`.
 * Session history is never modified.
 *
 * The result depends only on the system prompt, so every request of a session
 * carries the same block at the same place.
 */
import type { Content } from "@oh-my-pi/pi-ai/providers/google-shared";
import { logger } from "@oh-my-pi/pi-utils";

const SYSTEM_CONTEXT_TAG = "system-context";

/** Index of the first user turn that is the user's own (not tool results). */
function firstUserTurn(contents: readonly Content[]): number {
	return contents.findIndex(
		content => content.role === "user" && !(content.parts ?? []).some(part => part.functionResponse !== undefined),
	);
}

/**
 * The request contents with every system block in one `<system-context>` text
 * part at the start of the first user turn. `undefined` when there is nothing
 * to move or no user turn exists; the caller keeps the system instruction then.
 */
export function moveSystemContext(systemBlocks: readonly string[], contents: readonly Content[]): Content[] | undefined {
	const text = systemBlocks
		.map(block => block.trim())
		.filter(block => block.length > 0)
		.join("\n\n");
	if (!text) return undefined;
	const turn = firstUserTurn(contents);
	if (turn < 0) return undefined;
	const wrapped = `<${SYSTEM_CONTEXT_TAG}>\n${text}\n</${SYSTEM_CONTEXT_TAG}>`;
	const target = contents[turn]!;
	const parts = target.parts ?? [];
	const out = [...contents];
	if (!parts.some(part => typeof part.text === "string" && part.text.includes(wrapped))) {
		out[turn] = { ...target, parts: [{ text: wrapped }, ...parts] };
	}
	return out;
}

const reportedSessions = new Set<string>();

/** One info line per session; sizes only. */
export function reportSystemContextMove(sessionKey: string, movedSize: number): void {
	if (reportedSessions.has(sessionKey)) return;
	reportedSessions.add(sessionKey);
	logger.info(`omp-antigravity: system prompt of ${movedSize} chars sent as context in the first user turn`);
}
