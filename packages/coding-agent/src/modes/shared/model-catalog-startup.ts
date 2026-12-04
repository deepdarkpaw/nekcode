/**
 * Background model catalog refresh run once when an interactive frontend starts.
 * Shared by the built-in TUI and OpenTUI so both report the same outcome.
 */

import type { ModelRuntime } from "../../core/model-runtime.ts";
import { refreshModelCatalogs } from "../interactive/model-catalog-refresh.ts";

/** Upper bound for the startup refresh; a slow catalog must not keep the request alive. */
export const STARTUP_MODEL_REFRESH_TIMEOUT_MS = 15_000;

/** What the frontend does with the outcome. */
export interface StartupModelCatalogRefreshHost {
	/** Shows a transcript warning. */
	warn(message: string): void;
	/** Called after every finished refresh (even a partial one) to update the provider count. */
	refreshed(): void;
}

/** Warning shown when some providers could not be refreshed. */
export function startupModelRefreshWarning(providers: Iterable<string>): string {
	return `Could not refresh ${[...providers].join(", ")}; using cached models.`;
}

/**
 * Starts the refresh unless `NEK_OFFLINE` is set. Providers that failed are reported once;
 * a timeout or cancellation stays silent because cached catalogs are still in use.
 * Returns the settled promise (for tests), or undefined when offline.
 */
export function startStartupModelCatalogRefresh(
	modelRuntime: Pick<ModelRuntime, "refresh">,
	host: StartupModelCatalogRefreshHost,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> | undefined {
	if (env.NEK_OFFLINE) return undefined;
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), STARTUP_MODEL_REFRESH_TIMEOUT_MS);
	return refreshModelCatalogs(modelRuntime, controller.signal)
		.then((result) => {
			if (result.errors.size > 0) host.warn(startupModelRefreshWarning(result.errors.keys()));
			host.refreshed();
		})
		.catch(() => {})
		.finally(() => clearTimeout(timeout));
}
