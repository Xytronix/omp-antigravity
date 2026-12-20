/**
 * Per-model request facts (wire model id, effort routing, per-account wire
 * profiles). The
 * host does not carry custom fields through `registerProvider`, so the
 * extension keeps them here: seeded from the bundled rows, merged from every
 * discovery, and persisted in `<state dir>/models.json` so a process that
 * reads its roster from the host's model cache (and so skips discovery) still
 * sends each SKU's constants.
 */
import type { AntigravityModelWireProfile } from "../client-identity";
import { readStateFile, updateStateFile } from "../state";
import { type EffortKey, STATIC_ROWS } from "./catalog";

export interface ModelRouting {
	requestModelId?: string;
	effortRouting?: Partial<Record<EffortKey, string>>;
}

interface WireState {
	routing: Record<string, ModelRouting>;
	/** Profiles keyed by wire id, from the most recent discovery of any account. */
	profiles: Record<string, AntigravityModelWireProfile>;
	/** Profiles per serving account key, then wire id. */
	accounts: Record<string, Record<string, AntigravityModelWireProfile>>;
}

const STATE_FILE = "models.json";

function seedState(): WireState {
	const state: WireState = { routing: {}, profiles: {}, accounts: {} };
	for (const row of STATIC_ROWS) {
		state.routing[row.id] = {
			...(row.requestModelId ? { requestModelId: row.requestModelId } : {}),
			...(row.thinking?.effortRouting ? { effortRouting: { ...row.thinking.effortRouting } } : {}),
		};
		Object.assign(state.profiles, row.wireProfiles);
	}
	return state;
}

let state: WireState | undefined;

/** The bundled seed with a persisted `models.json` merged over it. */
function stateFrom(persisted: unknown): WireState {
	const seeded = seedState();
	if (persisted && typeof persisted === "object") {
		const value = persisted as Partial<WireState>;
		Object.assign(seeded.routing, value.routing);
		Object.assign(seeded.profiles, value.profiles);
		Object.assign(seeded.accounts, value.accounts);
	}
	return seeded;
}

function loadState(): WireState {
	state ??= stateFrom(readStateFile(STATE_FILE));
	return state;
}

export function routingFor(modelId: string): ModelRouting | undefined {
	return loadState().routing[modelId];
}

export function accountProfiles(accountKey: string | undefined): Record<string, AntigravityModelWireProfile> | undefined {
	return accountKey === undefined ? undefined : loadState().accounts[accountKey];
}

export function sharedProfiles(): Record<string, AntigravityModelWireProfile> {
	return loadState().profiles;
}

/** Whether any omp process on this machine has fetched an account's roster yet. */
export function rosterEverFetched(): boolean {
	if (Object.keys(loadState().accounts).length > 0) return true;
	const persisted = readStateFile(STATE_FILE) as Partial<WireState> | undefined;
	return Object.keys(persisted?.accounts ?? {}).length > 0;
}

/**
 * Merge one discovery's routing and the serving account's profiles into the
 * file as it is now (other omp processes write it too), then serve that.
 */
export function recordDiscovery(
	accountKey: string,
	routing: Record<string, ModelRouting>,
	profiles: Record<string, AntigravityModelWireProfile>,
): void {
	const apply = (current: WireState): WireState => {
		Object.assign(current.routing, routing);
		Object.assign(current.profiles, profiles);
		current.accounts[accountKey] = { ...current.accounts[accountKey], ...profiles };
		return current;
	};
	try {
		state = updateStateFile(STATE_FILE, persisted => apply(stateFrom(persisted)));
	} catch {
		// Memory still serves this process.
		state = apply(loadState());
	}
}

/** Drop the in-memory copy; tests only. */
export function resetWireStateForTest(): void {
	state = undefined;
}
