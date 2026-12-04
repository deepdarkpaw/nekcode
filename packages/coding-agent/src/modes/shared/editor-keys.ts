/**
 * Prompt editor keys that behave the same in both frontends: Escape (temporary handlers, abort,
 * leave bash mode, double-Escape action), the clear key (double press quits), restoring queued
 * messages, and pasting from the system clipboard.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { EditorComponent } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import { readClipboardText } from "../../utils/clipboard.ts";
import { extensionForImageMimeType, readClipboardImage } from "../../utils/clipboard-image.ts";
import type { EscapeHandlerStack } from "./escape-stack.ts";

/** Two presses within this window count as a double press. */
const DOUBLE_PRESS_MS = 500;

export interface EditorKeysHost {
	readonly escapeStack: EscapeHandlerStack;
	session(): AgentSession;
	editor(): EditorComponent;
	isBashMode(): boolean;
	/** Leave bash mode (the editor border changes back). */
	leaveBashMode(): void;
	/** Abort (when asked), put queued messages back in the editor and return how many. */
	restoreQueuedMessagesToEditor(options?: { abort?: boolean }): number;
	/** The double-Escape actions. */
	openTree(): void;
	openFork(): void;
	shutdown(): void;
	showStatus(message: string): void;
	requestRender(): void;
}

export class EditorKeys {
	private lastEscape = 0;
	private lastClear = 0;
	private readonly host: EditorKeysHost;

	constructor(host: EditorKeysHost) {
		this.host = host;
	}

	/** Escape: the newest temporary handler wins; otherwise abort streaming/bash or run double-escape. */
	escape(): void {
		const host = this.host;
		if (host.escapeStack.dispatch()) return;
		const session = host.session();
		if (session.isStreaming) {
			host.restoreQueuedMessagesToEditor({ abort: true });
		} else if (session.isBashRunning) {
			session.abortBash();
		} else if (host.isBashMode()) {
			host.editor().setText("");
			host.leaveBashMode();
		} else if (!host.editor().getText().trim()) {
			// Double escape with an empty editor opens /tree or /fork, per setting.
			const action = session.settingsManager.getDoubleEscapeAction();
			if (action === "none") return;
			const now = Date.now();
			if (now - this.lastEscape < DOUBLE_PRESS_MS) {
				if (action === "tree") host.openTree();
				else host.openFork();
				this.lastEscape = 0;
			} else {
				this.lastEscape = now;
			}
		}
	}

	/** The clear key: clears the editor; a second press within the window quits. */
	clear(): void {
		const now = Date.now();
		if (now - this.lastClear < DOUBLE_PRESS_MS) {
			this.host.shutdown();
			return;
		}
		this.host.editor().setText("");
		this.host.requestRender();
		this.lastClear = now;
	}

	/** The dequeue key: queued messages back into the editor. */
	dequeue(): void {
		const restored = this.host.restoreQueuedMessagesToEditor();
		if (restored === 0) this.host.showStatus("No queued messages to restore");
		else this.host.showStatus(`Restored ${restored} queued message${restored > 1 ? "s" : ""} to editor`);
	}

	/** Paste an image (attached by its temporary file path) or text from the system clipboard. */
	async pasteClipboard(): Promise<void> {
		try {
			const image = await readClipboardImage();
			if (image) {
				const ext = extensionForImageMimeType(image.mimeType) ?? "png";
				const filePath = path.join(os.tmpdir(), `pi-clipboard-${crypto.randomUUID()}.${ext}`);
				fs.writeFileSync(filePath, Buffer.from(image.bytes));
				this.host.editor().insertTextAtCursor?.(filePath);
				this.host.requestRender();
				return;
			}
			const text = await readClipboardText();
			if (text) {
				this.host.editor().insertTextAtCursor?.(text);
				this.host.requestRender();
			}
		} catch {
			// Clipboard errors (no permission, no tool) are ignored.
		}
	}
}
