import type { MarkdownTheme } from "@earendil-works/pi-tui";
import type { CompactionSummaryMessage } from "../../../core/messages.ts";
import { getMarkdownTheme } from "../theme/theme.ts";
import { SummaryMessageComponent } from "./summary-message.ts";

/** A compaction summary message with collapsed/expanded state. */
export class CompactionSummaryMessageComponent extends SummaryMessageComponent {
	constructor(message: CompactionSummaryMessage, markdownTheme: MarkdownTheme = getMarkdownTheme()) {
		const title = `Compacted from ${message.tokensBefore.toLocaleString()} tokens`;
		super({ label: "compaction", summary: message.summary, title }, markdownTheme);
	}
}
