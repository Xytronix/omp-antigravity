/**
 * Small JSON state files shared by every omp process on the machine (the
 * provider cooldown latch and discovered per-account wire profiles). They live
 * in `<agent dir>/omp-antigravity/`, or `OMP_ANTIGRAVITY_STATE_DIR`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";

export function stateDir(): string {
	return process.env.OMP_ANTIGRAVITY_STATE_DIR || path.join(getAgentDir(), "omp-antigravity");
}

/** Read a JSON state file; a missing or corrupt file reads as `undefined`. */
export function readStateFile(name: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(path.join(stateDir(), name), "utf8")) as unknown;
	} catch {
		return undefined;
	}
}

/** Replace a JSON state file atomically (write a sibling, then rename over it). */
export function writeStateFile(name: string, value: unknown): void {
	const dir = stateDir();
	fs.mkdirSync(dir, { recursive: true });
	const target = path.join(dir, name);
	const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
	fs.renameSync(temp, target);
}

const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 10_000;
const LOCK_POLL_MS = 10;

/** Holds `<name>.lock` (exclusive create); breaks a lock older than {@link LOCK_STALE_MS}. */
function acquireLock(lockPath: string): void {
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			fs.closeSync(fs.openSync(lockPath, "wx", 0o600));
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		try {
			if (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
				fs.rmSync(lockPath, { force: true });
				continue;
			}
		} catch {
			// Released between the create and the stat: try again.
			continue;
		}
		if (Date.now() >= deadline) throw new Error(`state file lock busy: ${lockPath}`);
		Bun.sleepSync(LOCK_POLL_MS);
	}
}

/**
 * Read-modify-write a JSON state file under `<name>.lock`, so concurrent omp
 * processes merge their changes instead of the last writer dropping the
 * others'. `mutate` gets the current contents (`undefined` when missing or
 * corrupt) and returns the value to store.
 */
export function updateStateFile<T>(name: string, mutate: (current: unknown) => T): T {
	const dir = stateDir();
	fs.mkdirSync(dir, { recursive: true });
	const lockPath = path.join(dir, `${name}.lock`);
	acquireLock(lockPath);
	try {
		const next = mutate(readStateFile(name));
		writeStateFile(name, next);
		return next;
	} finally {
		fs.rmSync(lockPath, { force: true });
	}
}
