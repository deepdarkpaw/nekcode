import { oauthErrorHtml, oauthSuccessHtml } from "@earendil-works/pi-ai/utils/oauth-page";
import { describe, expect, it } from "vitest";

describe("OAuth callback pages", () => {
	it("renders both outcomes with the shared colored logo and escaped text", () => {
		const text = `<client & "name">`;
		const success = oauthSuccessHtml(text);
		const failure = oauthErrorHtml(text, "'details' <here>");
		expect(success).toContain("Authentication successful");
		expect(failure).toContain("Authentication failed");
		expect(failure).toContain("&#39;details&#39; &lt;here&gt;");
		for (const page of [success, failure]) {
			expect(page).toContain("&lt;client &amp; &quot;name&quot;&gt;");
			expect(page).not.toContain(text);
			for (const color of ["#F09082", "#4D9ABF", "#F1BE58"]) expect(page).toContain(`fill="${color}"`);
		}
	});
});
