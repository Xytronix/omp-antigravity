/**
 * omp-antigravity: registers the `google-antigravity` provider (Google
 * Antigravity / Cloud Code Assist OAuth) on omp builds that no longer ship it.
 *
 * A host that ships a built-in `google-antigravity` provider (older omp builds)
 * keeps it: the extension logs one line and registers nothing. A host older
 * than the supported floor, or one that lacks one of the internals the
 * provider calls, gets one error line saying so and no provider. The
 * implementation is imported only after these checks, so such a host never
 * evaluates it.
 */
// Host internals are imported by subpath, never from the `@oh-my-pi/pi-ai` root:
// omp serves the bare root to extensions through a legacy compatibility shim,
// which fails to load under Bun 1.5.
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry/registry";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { MIN_OMP_VERSION, PROVIDER_ID, TESTED_OMP_VERSION } from "./constants";

const TESTED_WITH = `omp ${TESTED_OMP_VERSION}`;

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export default async function antigravityExtension(pi: ExtensionAPI): Promise<void> {
	if (getProviderDefinition(PROVIDER_ID) !== undefined) {
		pi.logger.info(`omp-antigravity: the host has a built-in ${PROVIDER_ID} provider; the extension stays inactive`);
		return;
	}
	let problem: string | undefined;
	try {
		const compat = await import("./host-compat");
		const old = compat.hostBelowFloor();
		const missing = compat.missingHostExports();
		if (old !== undefined) problem = `this omp is ${old}, older than ${MIN_OMP_VERSION}`;
		else if (missing.length > 0) problem = `this omp lacks ${missing.join(", ")}`;
	} catch (error) {
		problem = `this omp lacks ${describe(error)}`;
	}
	if (problem !== undefined) {
		pi.logger.error(`omp-antigravity: ${problem} (tested with ${TESTED_WITH}); ${PROVIDER_ID} is not registered`);
		return;
	}
	try {
		const { registerAntigravityProvider } = await import("./provider");
		registerAntigravityProvider(pi);
	} catch (error) {
		pi.logger.error(`omp-antigravity: registering ${PROVIDER_ID} failed (tested with ${TESTED_WITH}): ${describe(error)}`);
	}
}
