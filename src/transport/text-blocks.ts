/**
 * `GoogleTextBlocks` with public `appendText` / `appendThinking` /
 * `sign`, which the planning-leak buffer and markup healing feed rewritten text
 * through (omp keeps them private). Antigravity streams thought text
 * verbatim, so the fence stripper the healed mode uses is not carried over.
 */
import type { AssistantMessage, TextContent, ThinkingContent } from "@oh-my-pi/pi-ai/types";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	isThinkingPart,
	pushBlockEndEvent,
	retainThoughtSignature,
	startTextOrThinkingBlock,
} from "@oh-my-pi/pi-ai/providers/google-shared";
import type { Part } from "@oh-my-pi/pi-ai/providers/google-types";

export class GoogleTextBlocks {
	readonly #output: AssistantMessage;
	readonly #stream: AssistantMessageEventStream;
	readonly #onBlockStart: (() => void) | undefined;
	#block: TextContent | ThinkingContent | null = null;
	#contentIndex = -1;

	/** `onBlockStart` runs before each `text_start`/`thinking_start`, e.g. to emit the stream's `start` first. */
	constructor(
		output: AssistantMessage,
		stream: AssistantMessageEventStream,
		onBlockStart?: () => void,
	) {
		this.#output = output;
		this.#stream = stream;
		this.#onBlockStart = onBlockStart;
	}

	/** Folds one response part; parts without text are ignored. */
	push(part: Part): void {
		const { text, thoughtSignature } = part;
		if (text === undefined) return;
		const isThinking = isThinkingPart(part);
		if (text === "") {
			if (thoughtSignature && !part.functionCall) this.sign(thoughtSignature, isThinking);
			return;
		}
		if (isThinking) this.appendThinking(text, thoughtSignature);
		else this.appendText(text, thoughtSignature);
	}

	/**
	 * Places a signature-only part's signature: an unmarked one signs the open block
	 * (Gemini's trailing part after a reply), a thought part signs thinking of its own.
	 */
	sign(signature: string, isThought: boolean): void {
		const signed = isThought && this.#block?.type !== "thinking" ? this.#open(true) : this.#block;
		if (signed) this.#sign(signed, signature);
	}

	/** Appends reply text to the open text block, opening one if needed. */
	appendText(text: string, signature?: string): void {
		const block = this.#block?.type === "text" ? this.#block : this.#open(false);
		this.#sign(block, signature);
		block.text += text;
		this.#stream.push({ type: "text_delta", contentIndex: this.#contentIndex, delta: text, partial: this.#output });
	}

	/** Appends thought text to the open thinking block, opening one if needed. */
	appendThinking(text: string, signature?: string): void {
		const block = this.#block?.type === "thinking" ? this.#block : this.#open(true);
		this.#sign(block, signature);
		const delta = text;
		if (!delta) return;
		block.thinking += delta;
		this.#stream.push({ type: "thinking_delta", contentIndex: this.#contentIndex, delta, partial: this.#output });
	}

	/** Ends the open block. */
	close(): void {
		const block = this.#block;
		if (!block) return;
		this.#block = null;
		pushBlockEndEvent(block, this.#contentIndex, this.#output, this.#stream);
	}

	#open(isThinking: true): ThinkingContent;
	#open(isThinking: false): TextContent;
	#open(isThinking: boolean): TextContent | ThinkingContent;
	#open(isThinking: boolean): TextContent | ThinkingContent {
		this.close();
		const block = startTextOrThinkingBlock(isThinking, this.#output, this.#stream, this.#onBlockStart);
		this.#block = block;
		this.#contentIndex = this.#output.content.length - 1;
		return block;
	}

	/** Keeps the newest non-empty signature a block's parts carried; an unsigned block gets no signature key. */
	#sign(block: TextContent | ThinkingContent, signature: string | undefined): void {
		if (!signature) return;
		if (block.type === "thinking")
			block.thinkingSignature = retainThoughtSignature(block.thinkingSignature, signature);
		else block.textSignature = retainThoughtSignature(block.textSignature, signature);
	}
}
