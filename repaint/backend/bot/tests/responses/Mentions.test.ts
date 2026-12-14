import { describe, expect, test } from "vitest";
import {
	breakMassMentions,
	compileResponse,
	renderCompiledResponse,
	type ResponseTemplateObject
} from "@repaint/responses";

const VARIABLES = {
	reason: { type: "string", description: "A reason.", example: "Spam" }
} as const;

/**
 * Renders a server's own template with a reason a moderator or member wrote.
 *
 * @param template The template.
 * @returns The message body.
 */
function render(template: ResponseTemplateObject): Record<string, unknown> {
	const result = renderCompiledResponse(
		compileResponse("normal", VARIABLES, template),
		"1",
		"test",
		{ reason: "@everyone look" }
	);

	if (result.status !== "ready") throw new Error(JSON.stringify(result));
	return result.body as Record<string, unknown>;
}

describe("mentions", () => {
	test("a template without ping settings pings nobody", () => {
		expect(render({ content: "${reason}" }).allowed_mentions).toEqual({ parse: [] });
	});

	test("a template's own ping settings are kept", () => {
		expect(
			render({ content: "${reason}", allowed_mentions: { parse: ["users"] } })
				.allowed_mentions
		).toEqual({ parse: ["users"] });
	});

	test("text a person wrote can't ping everyone or a role, but keeps user mentions", () => {
		const broken = breakMassMentions("@everyone @here <@&123> <@456>");

		expect(broken).not.toMatch(/@everyone|@here|<@&/);
		expect(broken).toContain("<@456>");
	});
});
