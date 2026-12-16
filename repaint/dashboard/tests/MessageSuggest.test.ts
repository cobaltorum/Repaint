import { expect, test } from "vitest";

import { findSuggestions } from "@/components/message-editor/Suggest";
import { emojiText, parseEmoji, selectProblem } from "@/components/message-editor/Components";

const variables = {
	target_id: { type: "string", description: "Target", example: "1" },
	target_username: { type: "string", description: "Name", example: "a" },
	reason: { type: "string", description: "Reason", example: "x" },
	roles: { type: "collection", description: "Roles", example: [], items: {} }
} as never;

test("typing $ in text suggests variables and replaces what was typed", () => {
	const found = findSuggestions("Hi ${tar", 8, { mode: "template", variables });

	expect(found?.start).toBe(3);
	expect(found?.suggestions.map(entry => entry.insert)).toEqual([
		"${target_id}",
		"${target_username}"
	]);
	expect(findSuggestions("Hi there", 8, { mode: "template", variables })).toBeNull();
});

test("collections are never suggested as text", () => {
	expect(
		findSuggestions("$", 1, { mode: "template", variables })?.suggestions.map(
			entry => entry.label
		)
	).not.toContain("roles");
});

test("an ID field suggests channels and roles by name, and ID variables after $", () => {
	const source = {
		mode: "id" as const,
		variables,
		channels: [
			{
				id: "111111111111111111",
				name: "general",
				type: 0,
				isPublic: true,
				isManageable: true
			}
		],
		roles: [{ id: "222222222222222222", name: "Generals", color: 0 }]
	};

	expect(findSuggestions("gen", 3, source)?.suggestions.map(entry => entry.insert)).toEqual([
		"111111111111111111",
		"222222222222222222"
	]);
	expect(
		findSuggestions("gen", 3, { ...source, idKinds: ["channel"] })?.suggestions
	).toHaveLength(1);
	expect(findSuggestions("$", 1, source)?.suggestions.map(entry => entry.insert)).toEqual([
		"${target_id}"
	]);
});

test("emoji round-trip between typed text and Discord's shape", () => {
	expect(parseEmoji("<a:party:123456789012345678>")).toEqual({
		name: "party",
		id: "123456789012345678",
		animated: true
	});
	expect(parseEmoji("🎉")).toEqual({ name: "🎉" });
	expect(parseEmoji(" ")).toBeUndefined();
	expect(emojiText({ name: "party", id: "123456789012345678" })).toBe(
		"<:party:123456789012345678>"
	);
});

test("dropdown problems are explained", () => {
	expect(selectProblem({ type: 3, options: [{ label: "A", value: "a" }] })).toBe("");
	expect(
		selectProblem({
			type: 3,
			options: [
				{ label: "A", value: "a" },
				{ label: "B", value: "a" }
			]
		})
	).toBe("Each option needs its own value.");
	expect(selectProblem({ type: 3, max_values: 3, options: [{ label: "A", value: "a" }] })).toBe(
		"People can't pick more options than there are."
	);
	expect(selectProblem({ type: 5, min_values: 3, max_values: 2 })).toContain(
		"Picks must be whole numbers"
	);
});
