/**
 * The startup header both frontends show above the transcript: logo, key hints (compact, or the
 * full list when expanded) and the onboarding line. Keys come from the configured keybindings.
 */

import * as path from "node:path";
import { APP_NAME, APP_TITLE } from "../../config.ts";
import type { AppKeybinding } from "../../core/keybindings.ts";
import type { SessionManager } from "../../core/session-manager.ts";
import { keyHint, keyText, rawKeyHint } from "../interactive/components/keybinding-hints.ts";
import { theme } from "../interactive/theme/theme.ts";
import { ExpandableText } from "./expandable-text.ts";

/** The header; `expanded` starts it with the full key list (verbose startup or expanded tools). */
export function createStartupHeader(version: string, expanded: boolean): ExpandableText {
	const logo = theme.bold(theme.fg("accent", APP_NAME)) + theme.fg("dim", ` v${version}`);
	const hint = (keybinding: AppKeybinding, description: string) => keyHint(keybinding, description);
	const expandedInstructions = [
		hint("app.interrupt", "to interrupt"),
		hint("app.clear", "to clear"),
		rawKeyHint(`${keyText("app.clear")} twice`, "to exit"),
		hint("app.exit", "to exit (empty)"),
		hint("app.suspend", "to suspend"),
		keyHint("tui.editor.deleteToLineEnd", "to delete to end"),
		hint("app.thinking.cycle", "to cycle thinking level"),
		rawKeyHint(`${keyText("app.model.cycleForward")}/${keyText("app.model.cycleBackward")}`, "to cycle models"),
		hint("app.model.select", "to select model"),
		hint("app.tools.expand", "to expand tools"),
		hint("app.thinking.toggle", "to expand thinking"),
		hint("app.editor.external", "for external editor"),
		rawKeyHint("/", "for commands"),
		rawKeyHint("!", "to run bash"),
		rawKeyHint("!!", "to run bash (no context)"),
		hint("app.message.followUp", "to queue follow-up"),
		hint("app.message.dequeue", "to edit all queued messages"),
		hint("app.clipboard.pasteImage", "to paste image (with text fallback)"),
		rawKeyHint("drop files", "to attach"),
	].join("\n");
	const compactInstructions = [
		hint("app.interrupt", "interrupt"),
		rawKeyHint(`${keyText("app.clear")}/${keyText("app.exit")}`, "clear/exit"),
		rawKeyHint("/", "commands"),
		rawKeyHint("!", "bash"),
		hint("app.tools.expand", "more"),
	].join(theme.fg("muted", " · "));
	const compactOnboarding = theme.fg(
		"dim",
		`Press ${keyText("app.tools.expand")} to show full startup help and loaded resources.`,
	);
	const onboarding = theme.fg(
		"dim",
		"nekcode can explain its own features and look up its docs. Ask it how to use or extend nekcode.",
	);
	return new ExpandableText(
		() => `${logo}\n${compactInstructions}\n${compactOnboarding}\n\n${onboarding}`,
		() => `${logo}\n${expandedInstructions}\n\n${onboarding}`,
		expanded,
		1,
		0,
	);
}

/** The terminal title: app, session name (when set) and the cwd's base name. */
export function terminalTitle(sessionManager: Pick<SessionManager, "getCwd" | "getSessionName">): string {
	const cwdBasename = path.basename(sessionManager.getCwd());
	const sessionName = sessionManager.getSessionName();
	return sessionName ? `${APP_TITLE} - ${sessionName} - ${cwdBasename}` : `${APP_TITLE} - ${cwdBasename}`;
}
