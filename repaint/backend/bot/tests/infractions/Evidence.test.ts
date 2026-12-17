import { describe, expect, test } from "vitest";
import { EvidenceKind, type InfractionEvidence } from "@repaint/database";
import {
	LISTED_EVIDENCE_LIMIT,
	compileResponse,
	createEvidenceListVariables,
	createResponseVariableExample,
	getCompiledResponseDefault,
	getResponseVariables,
	renderCompiledResponse
} from "@repaint/responses";

import { EVIDENCE_LIMITS, checkEvidence, parseEvidence } from "@lib/infractions/EvidenceInput.js";

const A = "https://discord.com/channels/1/2/3";
const B = "https://example.com/screenshot.png";

describe("parsing evidence", () => {
	test("makes each link its own item", () => {
		expect(parseEvidence([A, B])).toEqual([
			{ kind: EvidenceKind.Link, content: A },
			{ kind: EvidenceKind.Link, content: B }
		]);
	});

	test("joins the words between links into one text item", () => {
		expect(parseEvidence([A, "User", "spammed", "slurs", B, "again"])).toEqual([
			{ kind: EvidenceKind.Link, content: A },
			{ kind: EvidenceKind.Text, content: "User spammed slurs" },
			{ kind: EvidenceKind.Link, content: B },
			{ kind: EvidenceKind.Text, content: "again" }
		]);
	});

	test("unwraps links Discord was told not to embed", () => {
		expect(parseEvidence([`<${A}>`])).toEqual([{ kind: EvidenceKind.Link, content: A }]);
	});

	test("keeps other schemes as text, never as links", () => {
		expect(parseEvidence(["javascript:alert(1)", "data:text/html,hi"])).toEqual([
			{ kind: EvidenceKind.Text, content: "javascript:alert(1) data:text/html,hi" }
		]);
	});

	test("keeps a quoted argument's spaces in its text", () => {
		expect(parseEvidence(["Spammed in general", A])).toEqual([
			{ kind: EvidenceKind.Text, content: "Spammed in general" },
			{ kind: EvidenceKind.Link, content: A }
		]);
	});

	test("ignores empty words", () => {
		expect(parseEvidence(["", "  "])).toEqual([]);
	});
});

describe("checking evidence", () => {
	test("accepts evidence within the limits", () => {
		expect(checkEvidence(parseEvidence([A, "fine"]))).toBeNull();
	});

	test("refuses more items than one command may add", () => {
		const links = Array.from({ length: EVIDENCE_LIMITS.items + 1 }, (_, i) => `${B}?${i}`);
		expect(checkEvidence(parseEvidence(links))).toBe("too_many");
	});

	test("refuses a link that's too long", () => {
		const link = `${B}?${"a".repeat(EVIDENCE_LIMITS.link)}`;
		expect(checkEvidence(parseEvidence([link]))).toBe("item_too_long");
	});

	test("refuses text that's too long", () => {
		expect(checkEvidence(parseEvidence(["a".repeat(EVIDENCE_LIMITS.text + 1)]))).toBe(
			"item_too_long"
		);
	});
});

/**
 * Builds stored evidence for the collection tests.
 */
function stored(count: number, content: string): InfractionEvidence[] {
	return Array.from({ length: count }, (_, index) => ({
		id: index + 1,
		guild_id: "1",
		infraction_id: 1,
		author_id: "2",
		kind: EvidenceKind.Link,
		message_id: null,
		attachment_ids: [],
		content,
		created_at: new Date(0)
	}));
}

describe("evidence collections", () => {
	test("numbers the pieces from the given position", () => {
		const variables = createEvidenceListVariables("evidence_added", stored(2, A), 4);

		expect(variables.evidence_added.map(item => item.position)).toEqual([4, 5]);
		expect(variables.evidence_added[0]).toMatchObject({
			is_link: true,
			author_mention: "<@2>"
		});
		expect(variables.evidence_added_count).toBe(2);
		expect(variables.evidence_added_more).toBe(0);
	});

	test("holds at most the listed limit and counts the rest", () => {
		const variables = createEvidenceListVariables("infraction_evidence", stored(25, A));

		expect(variables.infraction_evidence).toHaveLength(LISTED_EVIDENCE_LIMIT);
		expect(variables.infraction_evidence_count).toBe(25);
		expect(variables.infraction_evidence_more).toBe(25 - LISTED_EVIDENCE_LIMIT);
	});

	test.each([
		"logging.ban_done",
		"logging.warn_done",
		"inspect_infraction.result",
		"logging.evidence_added",
		"logging.evidence_deleted"
	] as const)("%s stays within Discord's text limit with the longest evidence", key => {
		const evidence = stored(
			EVIDENCE_LIMITS.items,
			`https://example.com/${"a".repeat(EVIDENCE_LIMITS.link)}`
		);
		const variables = {
			...createResponseVariableExample(getResponseVariables(key)),
			...createEvidenceListVariables("infraction_evidence", evidence),
			...createEvidenceListVariables("evidence_added", evidence),
			...createEvidenceListVariables("evidence_deleted", evidence)
		};
		const result = renderCompiledResponse(
			getCompiledResponseDefault(key),
			"1",
			key,
			variables
		);
		const text = JSON.stringify(result).match(/"content":"(?:[^"\\]|\\.)*"/g) ?? [];

		expect(result.status).toBe("ready");
		expect(text.join("").length).toBeLessThanOrEqual(4_000);
		expect(text.join("")).toContain(`${EVIDENCE_LIMITS.items - LISTED_EVIDENCE_LIMIT} more`);
	});
});

test("evidence logs can link every copy of the infraction's log", () => {
	const key = "logging.evidence_added";
	const result = renderCompiledResponse(
		compileResponse("normal", getResponseVariables(key), {
			content: {
				$each: "infraction_log_urls",
				$as: "log",
				$template: "<#${log.channel_id}>: ${log.url}",
				$separator: "\n"
			}
		}),
		"1",
		key,
		{
			...createResponseVariableExample(getResponseVariables(key)),
			infraction_log_urls: [
				{ url: "https://discord.com/channels/1/2/3", channel_id: "2" },
				{ url: "https://discord.com/channels/1/4/5", channel_id: "4" }
			]
		}
	);

	expect(result).toMatchObject({
		status: "ready",
		body: {
			content: "<#2>: https://discord.com/channels/1/2/3\n<#4>: https://discord.com/channels/1/4/5"
		}
	});
});
