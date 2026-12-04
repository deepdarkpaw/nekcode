import { APP_NAME, NEK_VERSION, VERSION } from "../config.ts";

/** The same version banner for the metadata-only CLI and validated mixed-flag requests. */
export function printVersion(): void {
	console.log(`${APP_NAME} ${NEK_VERSION} (pi ${VERSION})`);
}
