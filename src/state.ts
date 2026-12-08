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
