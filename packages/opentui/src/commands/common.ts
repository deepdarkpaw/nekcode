import { existsSync } from "node:fs";
import type { ModeContext } from "../mode/mode-context.ts";

export function reportOperationError(ctx: ModeContext, prefix: string, error: unknown): void {
	ctx.showError(`${prefix}: ${error instanceof Error ? error.message : String(error)}`);
}

export function existingPathCompletion(prefix: string): { value: string; label: string }[] | null {
	if (!prefix || !existsSync(prefix)) return null;
	return [{ value: prefix, label: prefix }];
}
