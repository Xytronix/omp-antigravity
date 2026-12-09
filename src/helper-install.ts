/**
 * Locates the network helper (see `google-http.ts`). `OMP_ANTIGRAVITY_HELPER`
 * names a local build. Otherwise the build for this platform is downloaded
 * once from the extension's GitHub release into the state directory, and the
 * file is used only while its SHA-256 matches the one pinned in
 * `helper-checksums.ts`, checked again by every omp process that starts it.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { HELPER_SHA256, HELPER_VERSION } from "./helper-checksums";
import { stateDir } from "./state";

const RELEASE_URL = `https://github.com/Xytronix/omp-antigravity/releases/download/v${HELPER_VERSION}`;

/** Release asset name of the helper build for a platform, if one is published. */
export function helperAssetName(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | undefined {
	const os = platform === "win32" ? "windows" : platform === "darwin" || platform === "linux" ? platform : undefined;
	if (!os || (arch !== "x64" && arch !== "arm64")) return undefined;
	return `omp-antigravity-helper-${os}-${arch}${os === "windows" ? ".exe" : ""}`;
}

/**
 * Returns `target` once it holds the file at `url` whose SHA-256 is `expected`.
 * A file already there with that digest is kept; anything else is replaced by
 * a fresh download, which is written only when its digest matches.
 */
export async function installHelper(url: string, expected: string, target: string): Promise<string> {
	try {
		if (createHash("sha256").update(fs.readFileSync(target)).digest("hex") === expected) return target;
	} catch {
		// Not downloaded yet.
	}
	const response = await fetch(url);
	if (!response.ok) throw new Error(`downloading ${url} failed: ${response.status} ${response.statusText}`);
	const bytes = new Uint8Array(await response.arrayBuffer());
	const actual = createHash("sha256").update(bytes).digest("hex");
	if (actual !== expected) throw new Error(`${url} has SHA-256 ${actual}, not the pinned ${expected}, so it was not installed`);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(temp, bytes, { mode: 0o755 });
	fs.renameSync(temp, target);
	return target;
}

const LOCAL_BUILD = "for a local build, run scripts/build-helper.sh and set OMP_ANTIGRAVITY_HELPER to the helper it built";

/** Path of the helper to start: the `OMP_ANTIGRAVITY_HELPER` build, or the verified release build. */
export async function resolveHelperPath(): Promise<string> {
	const override = process.env.OMP_ANTIGRAVITY_HELPER;
	if (override) {
		if (!fs.existsSync(override)) throw new Error(`OMP_ANTIGRAVITY_HELPER names ${override}, which does not exist`);
		return override;
	}
	const asset = helperAssetName() ?? `omp-antigravity-helper-${process.platform}-${process.arch}`;
	const expected = HELPER_SHA256[asset];
	const release = `release v${HELPER_VERSION}`;
	if (expected === undefined) {
		throw new Error(`${release} publishes no ${asset}, so there is no helper for ${process.platform}-${process.arch}; ${LOCAL_BUILD}`);
	}
	try {
		return await installHelper(`${RELEASE_URL}/${asset}`, expected, path.join(stateDir(), "helper", HELPER_VERSION, asset));
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(`${asset} of ${release} could not be installed (${reason}); ${LOCAL_BUILD}`, { cause: error });
	}
}
