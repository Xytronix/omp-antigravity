/**
 * Host helpers that only the `@oh-my-pi/pi-ai` package root exports.
 *
 * A compiled omp binary serves extensions only the host modules in its bundled
 * module map, where the root is the one entry these helpers live in. An omp run
 * from source on Bun 1.5 serves the bare root through a compatibility shim that
 * fails to load ("Export named 'streamSimple' not found"); there the helpers
 * come from the source files that define them, which a compiled binary does not
 * serve.
 */
import type * as PiAi from "@oh-my-pi/pi-ai";

export type HostRoot = Pick<typeof PiAi, "mapGoogleToolChoice" | "standardEffort" | "withAuth">;

/** Defining modules of the {@link HostRoot} helpers; present only when omp runs from source. */
export const SOURCE_ONLY_MODULES = ["@oh-my-pi/pi-ai/auth-retry", "@oh-my-pi/pi-ai/stream"] as const;

async function loadHostRoot(): Promise<HostRoot> {
	try {
		return await import("@oh-my-pi/pi-ai");
	} catch (rootError) {
		try {
			const [authRetry, stream] = await Promise.all([
				import("@oh-my-pi/pi-ai/auth-retry"),
				import("@oh-my-pi/pi-ai/stream"),
			]);
			return { withAuth: authRetry.withAuth, mapGoogleToolChoice: stream.mapGoogleToolChoice, standardEffort: stream.standardEffort };
		} catch {
			throw rootError;
		}
	}
}

export const hostRoot: HostRoot = await loadHostRoot();
