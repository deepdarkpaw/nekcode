/**
 * Dim status lines in the built-in TUI's transcript. Back-to-back status messages update one line
 * instead of piling up; managed-tool download updates form one group.
 */

import { type Container, Spacer, Text, type TUI } from "@earendil-works/pi-tui";
import type { ToolStatus } from "../../utils/tools-manager.ts";
import { theme } from "./theme/theme.ts";

export class TranscriptStatusLines {
	private lastSpacer: Spacer | undefined;
	private lastText: Text | undefined;
	private managedToolStarted = false;
	private readonly chat: Container;
	private readonly ui: Pick<TUI, "requestRender">;

	constructor(chat: Container, ui: Pick<TUI, "requestRender">) {
		this.chat = chat;
		this.ui = ui;
	}

	/** Show a status message; it replaces the previous one when nothing was added in between. */
	show(message: string): void {
		const children = this.chat.children;
		const last = children.at(-1);
		const secondLast = children.at(-2);
		if (last && secondLast && last === this.lastText && secondLast === this.lastSpacer) {
			this.lastText.setText(theme.fg("dim", message));
			this.ui.requestRender();
			return;
		}
		const spacer = new Spacer(1);
		const text = new Text(theme.fg("dim", message), 1, 0);
		this.chat.addChild(spacer);
		this.chat.addChild(text);
		this.lastSpacer = spacer;
		this.lastText = text;
		this.ui.requestRender();
	}

	/** A managed-tool status update (fd/rg download); the first one opens the group with a spacer. */
	showManagedTool(status: ToolStatus): void {
		if (!this.managedToolStarted) {
			this.chat.addChild(new Spacer(1));
			this.managedToolStarted = true;
		}
		const message = status.type === "warning" ? `Warning: ${status.message}` : status.message;
		const color = status.type === "warning" ? "warning" : "dim";
		this.chat.addChild(new Text(theme.fg(color, message), 1, 0));
		this.lastSpacer = undefined;
		this.lastText = undefined;
		this.ui.requestRender();
	}
}
