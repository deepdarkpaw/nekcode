import type { MarkdownTheme } from "@earendil-works/pi-tui";
import type { BranchSummaryMessage } from "../../../core/messages.ts";
import { getMarkdownTheme } from "../theme/theme.ts";
import { SummaryMessageComponent } from "./summary-message.ts";

/** A branch summary message with collapsed/expanded state. */
export class BranchSummaryMessageComponent extends SummaryMessageComponent {
	constructor(message: BranchSummaryMessage, markdownTheme: MarkdownTheme = getMarkdownTheme()) {
		super(
			{ label: "branch", summary: message.summary, title: "Branch Summary", collapsed: "Branch summary" },
			markdownTheme,
		);
	}
}
