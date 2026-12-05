/**
 * `/reload` for both frontends: the refusals, the progress box in the editor slot, and the order of
 * the steps. What each step does to the screen (editor slot, transcript rebuild, settings, theme,
 * autocomplete, shortcuts, resources) is the frontend's, through {@link ReloadHost}.
 */

import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import { errorMessage } from "../../utils/errors.ts";
import { DynamicBorder } from "../interactive/components/dynamic-border.ts";
import { setRegisteredThemes, theme } from "../interactive/theme/theme.ts";

/** The progress box shown in the editor slot while reloading. */
export function createReloadBox(): Container {
	const box = new Container();
	const borderColor = (text: string) => theme.fg("border", text);
	box.addChild(new DynamicBorder(borderColor));
	box.addChild(new Spacer(1));
	box.addChild(
		new Text(
			theme.fg("muted", "Reloading keybindings, extensions, skills, prompts, themes, and context files..."),
			1,
			0,
		),
	);
	box.addChild(new Spacer(1));
	box.addChild(new DynamicBorder(borderColor));
	return box;
}

export interface ReloadHost {
	readonly session: AgentSession;
	readonly keybindings: KeybindingsManager;
	showStatus(message: string): void;
	showWarning(message: string): void;
	showError(message: string): void;
	/** Undo extension UI (widgets, header/footer, dialogs, custom editor, …). */
	resetExtensionUI(): void;
	/**
	 * Show `box` in the editor slot and let it render. `restore(editor)` puts an editor back: the
	 * current one after a reload, the one from before the box when the reload failed.
	 */
	showReloadBox(box: Container): Promise<{ restoreCurrentEditor(): void; restorePreviousEditor(): void }>;
	/** Re-read display settings and rebuild the transcript from the session (before session_start handlers). */
	rebuildTranscript(): void;
	/** Expand or collapse the active header like the tool output. */
	syncHeaderExpansion(): void;
	applySettings(): void;
	applyThemeFromSettings(): Promise<void>;
	setupAutocomplete(): void;
	setupExtensionShortcuts(): void;
	showLoadedResources(): void;
	/** Save trust for a project that gained trust-requiring resources during an implicitly trusted session. */
	saveImplicitProjectTrust(): boolean;
}

/**
 * Reload keybindings, extensions, skills, prompts, themes and context files. Refused while a
 * response streams or a compaction runs. The transcript is rebuilt before extensions' session_start
 * handlers run, so their output lands after it.
 */
export async function reloadSession(host: ReloadHost): Promise<void> {
	if (host.session.isStreaming) {
		host.showWarning("Wait for the current response to finish before reloading.");
		return;
	}
	if (host.session.isCompacting) {
		host.showWarning("Wait for compaction to finish before reloading.");
		return;
	}

	host.resetExtensionUI();
	const box = await host.showReloadBox(createReloadBox());

	let transcriptRebuilt = false;
	const rebuildBeforeSessionStart = () => {
		if (transcriptRebuilt) return;
		host.rebuildTranscript();
		transcriptRebuilt = true;
	};
	let boxDismissed = false;
	try {
		await host.session.reload({ beforeSessionStart: rebuildBeforeSessionStart });
		rebuildBeforeSessionStart();
		host.keybindings.reload();
		host.syncHeaderExpansion();
		setRegisteredThemes(host.session.resourceLoader.getThemes().themes);
		host.applySettings();
		await host.applyThemeFromSettings();
		host.setupAutocomplete();
		host.setupExtensionShortcuts();
		host.showLoadedResources();
		const savedImplicitProjectTrust = host.saveImplicitProjectTrust();
		const modelsJsonError = host.session.modelRuntime.getError();
		if (modelsJsonError) host.showError(`models.json error: ${modelsJsonError}`);
		host.showStatus(
			savedImplicitProjectTrust
				? "Reloaded keybindings, extensions, skills, prompts, themes, and context files; saved project trust"
				: "Reloaded keybindings, extensions, skills, prompts, themes, and context files",
		);
		box.restoreCurrentEditor();
		boxDismissed = true;
	} catch (error) {
		if (!boxDismissed) box.restorePreviousEditor();
		host.showError(`Reload failed: ${errorMessage(error)}`);
	}
}
