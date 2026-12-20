/**
 * Provider-wide request latch.
 *
 * After Cloud Code Assist refuses a request in a way that implicates the
 * client rather than one account (an unattributed 429), every google-antigravity
 * request is held back until the cooldown expires, so retries, subagents, new
 * turns, discovery, and usage probes do not fan the refusal out across the
 * account pool. The latch lives in memory and in a JSON file under the state
 * directory; every check re-reads the file, so a latch another omp process
 * starts or extends is seen at once.
 *
 * `OMP_ANTIGRAVITY_COOLDOWN_MINUTES` sets the pause length (default 30); `0`
 * turns the latch off, while the refusal itself is still never retried or
 * rotated.
 */
import { terminalRefusalError } from "./errors";
import { readStateFile, updateStateFile } from "./state";

/** Default provider-wide pause after an unattributed refusal (30 min). */
export const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;

const COOLDOWN_FILE = "cooldown.json";

interface CooldownEntry {
	untilMs: number;
	reason: string;
}

/** Pause length from `OMP_ANTIGRAVITY_COOLDOWN_MINUTES`; invalid values fall back to the default. */
export function configuredCooldownMs(): number {
	const raw = process.env.OMP_ANTIGRAVITY_COOLDOWN_MINUTES;
	if (raw === undefined || raw.trim() === "") return DEFAULT_COOLDOWN_MS;
	const minutes = Number(raw);
	if (!Number.isFinite(minutes) || minutes < 0) return DEFAULT_COOLDOWN_MS;
	return Math.round(minutes * 60_000);
}

function parseEntry(raw: unknown): CooldownEntry | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const value = raw as Partial<CooldownEntry>;
	return typeof value.untilMs === "number" && typeof value.reason === "string"
		? { untilMs: value.untilMs, reason: value.reason }
		: undefined;
}

/** Copy of the cooldown file's entries; anything but a JSON object reads as none. */
function entriesOf(raw: unknown): Record<string, unknown> {
	return raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
}

export class ProviderCooldowns {
	readonly #file: string;
	readonly #cooldownMs: (() => number) | number;
	readonly #entries = new Map<string, CooldownEntry>();

	/** `cooldownMs` pins the pause length; omitted, each trip reads {@link configuredCooldownMs}. */
	constructor(options: { file?: string; cooldownMs?: number } = {}) {
		this.#file = options.file ?? COOLDOWN_FILE;
		this.#cooldownMs = options.cooldownMs ?? configuredCooldownMs;
	}

	/** Start (or extend) the provider's cooldown; a no-op while the pause length is `0`. Returns the deadline. */
	trip(provider: string, reason: string): number | undefined {
		const cooldownMs = typeof this.#cooldownMs === "number" ? this.#cooldownMs : this.#cooldownMs();
		if (cooldownMs <= 0) return undefined;
		const untilMs = Math.max(Date.now() + cooldownMs, this.#active(provider)?.untilMs ?? 0);
		const entry = { untilMs, reason };
		this.#entries.set(provider, entry);
		try {
			updateStateFile(this.#file, raw => ({ ...entriesOf(raw), [provider]: entry }));
		} catch {
			// The in-memory latch still holds this process back.
		}
		return untilMs;
	}

	/** Throws a terminal refusal while the provider is cooling down. */
	assertReady(provider: string): void {
		const entry = this.#active(provider);
		if (entry) {
			throw terminalRefusalError(
				`${provider} requests are paused on every account until ${new Date(entry.untilMs).toISOString()}: ${entry.reason}`,
			);
		}
	}

	/** Whether the provider is currently cooling down. */
	isCooling(provider: string): boolean {
		return this.#active(provider) !== undefined;
	}

	/** End the provider's cooldown now, in memory and in the shared file. */
	clear(provider: string): void {
		this.#entries.delete(provider);
		if (!(provider in entriesOf(readStateFile(this.#file)))) return;
		updateStateFile(this.#file, raw => {
			const entries = entriesOf(raw);
			delete entries[provider];
			return entries;
		});
	}

	/** The active deadline, if any. */
	until(provider: string): number | undefined {
		return this.#active(provider)?.untilMs;
	}

	#active(provider: string): CooldownEntry | undefined {
		const now = Date.now();
		const memory = this.#entries.get(provider);
		const persisted = parseEntry(entriesOf(readStateFile(this.#file))[provider]);
		// The later deadline wins: another process may have extended the shared latch.
		const latest = persisted && (!memory || persisted.untilMs > memory.untilMs) ? persisted : memory;
		if (!latest || latest.untilMs <= now) {
			this.#entries.delete(provider);
			return undefined;
		}
		this.#entries.set(provider, latest);
		return latest;
	}
}

/** The process-wide latch the transport, discovery, and usage probe share. */
export const providerCooldowns = new ProviderCooldowns();
