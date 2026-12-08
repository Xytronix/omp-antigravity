/**
 * omp-antigravity: registers the `google-antigravity` provider (Google
 * Antigravity / Cloud Code Assist OAuth) on omp builds that no longer ship it.
 *
 * A host that ships a built-in `google-antigravity` provider (older omp builds)
 * keeps it: the extension logs one line and registers nothing. A host that
 * lacks one of the internals the provider calls gets one error line naming it
 * and no provider. The implementation is imported only after both checks, so
 * such a host never evaluates it.
 */
import { getProviderDefinition } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { PROVIDER_ID, TESTED_OMP_VERSION } from "./constants";

const TESTED_WITH = `omp ${TESTED_OMP_VERSION}`;

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export default async function antigravityExtension(pi: ExtensionAPI): Promise<void> {
	if (getProviderDefinition(PROVIDER_ID) !== undefined) {
		pi.logger.info(`omp-antigravity: the host has a built-in ${PROVIDER_ID} provider; the extension stays inactive`);
		return;
	}
	let missing: string[];
	try {
		missing = (await import("./host-compat")).missingHostExports();
	} catch (error) {
		missing = [describe(error)];
	}
	if (missing.length > 0) {
		pi.logger.error(
			`omp-antigravity: this omp lacks ${missing.join(", ")} (tested with ${TESTED_WITH}); ${PROVIDER_ID} is not registered`,
		);
		return;
	}
	try {
		const { registerAntigravityProvider } = await import("./provider");
		registerAntigravityProvider(pi);
	} catch (error) {
		pi.logger.error(`omp-antigravity: registering ${PROVIDER_ID} failed (tested with ${TESTED_WITH}): ${describe(error)}`);
	}
}
