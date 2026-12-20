/**
 * A compiled omp binary serves an extension only the host modules in its
 * bundled module map (a marketplace install brings no `node_modules`), so an
 * import outside it fails to load there even when it resolves from source. The
 * fixture lists that map for the tested omp release: the keys
 * `collectBundledPiEntries()` returns in its
 * `packages/coding-agent/scripts/legacy-pi-virtual-module.ts`, for the
 * packages the extension uses.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TESTED_OMP_VERSION } from "../src/constants";
import { HOST_REQUIREMENTS } from "../src/host-compat";
import { SOURCE_ONLY_MODULES } from "../src/host-root";

const fixture = path.join(import.meta.dir, "fixtures", `omp-${TESTED_OMP_VERSION}-bundled-modules.txt`);
const bundled = new Set(fs.readFileSync(fixture, "utf8").split("\n").filter(Boolean));
const sourceOnly = new Set<string>(SOURCE_ONLY_MODULES);

/** Every runtime `@oh-my-pi/*` import in the extension source; type-only imports are erased. */
function hostImports(): Map<string, string[]> {
	const transpiler = new Bun.Transpiler({ loader: "ts" });
	const srcDir = path.join(import.meta.dir, "..", "src");
	const found = new Map<string, string[]>();
	for (const file of fs.readdirSync(srcDir, { recursive: true, encoding: "utf8" })) {
		if (!file.endsWith(".ts")) continue;
		for (const { path: specifier } of transpiler.scanImports(fs.readFileSync(path.join(srcDir, file), "utf8"))) {
			if (!specifier.startsWith("@oh-my-pi/")) continue;
			found.set(specifier, [...(found.get(specifier) ?? []), file]);
		}
	}
	return found;
}

describe("host modules", () => {
	it(`imports only modules the compiled omp ${TESTED_OMP_VERSION} binary serves`, () => {
		const imports = hostImports();
		expect(imports.size).toBeGreaterThan(0);
		const unserved = [...imports].filter(([specifier]) => !bundled.has(specifier) && !sourceOnly.has(specifier));
		expect(unserved).toEqual([]);
	});

	it("guards only modules the compiled binary serves", () => {
		expect(HOST_REQUIREMENTS.map(([specifier]) => specifier).filter(specifier => !bundled.has(specifier))).toEqual([]);
	});

	it("requires no internal omp 19.8.4 stopped exporting", () => {
		// Made module-private in omp 19.8.4; a host guard naming one refuses the provider there.
		const dropped: Record<string, string[]> = {
			"@oh-my-pi/pi-ai/providers/google-shared": [
				"FunctionCallOrder",
				"GoogleTextBlocks",
				"extractGoogleErrorMessage",
				"googleStreamChunkError",
				"mapStopReasonString",
			],
			"@oh-my-pi/pi-ai/providers/anthropic": ["shouldStripThinkingHistory"],
		};
		const required = HOST_REQUIREMENTS.flatMap(([specifier, , names]) => names.map(name => `${specifier}#${name}`));
		const gone = Object.entries(dropped).flatMap(([specifier, names]) => names.map(name => `${specifier}#${name}`));
		expect(required.filter(name => gone.includes(name))).toEqual([]);
	});
});
