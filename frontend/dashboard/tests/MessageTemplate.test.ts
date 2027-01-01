import { describe, expect, test } from "vitest";

import {
	colorToHex,
	countEmbedText,
	describePath,
	getAt,
	hexToColor,
	moveAt,
	setAt,
	setText,
	isWithin,
	partProblemMessage,
	unfinishedPart
} from "@/components/message-editor/Template";

describe("setAt", () => {
	test("returns a copy and leaves the original alone", () => {
		const template = { embeds: [{ title: "a" }] };
		const next = setAt(template, ["embeds", 0, "title"], "b");

		expect(getAt(next, ["embeds", 0, "title"])).toBe("b");
		expect(template.embeds[0]!.title).toBe("a");
	});

	test("creates what's missing on the way", () => {
		expect(setAt({}, ["embeds", 0, "author", "name"], "x")).toEqual({
			embeds: [{ author: { name: "x" } }]
		});
	});

	test("undefined removes a key or an entry", () => {
		expect(setAt({ a: 1, b: 2 }, ["a"], undefined)).toEqual({ b: 2 });
		expect(setAt({ list: [1, 2, 3] }, ["list", 1], undefined)).toEqual({ list: [1, 3] });
	});
});

describe("setText", () => {
	test("clearing the last text in an author removes the author", () => {
		const template = { embeds: [{ title: "t", author: { name: "n" } }] };

		expect(setText(template, ["embeds", 0, "author", "name"], "")).toEqual({
			embeds: [{ title: "t" }]
		});
	});

	test("an emptied embed or field stays until it's removed", () => {
		expect(setText({ embeds: [{ title: "t" }] }, ["embeds", 0, "title"], "")).toEqual({
			embeds: [{}]
		});
		expect(
			setText(
				{ embeds: [{ fields: [{ name: "n" }] }] },
				["embeds", 0, "fields", 0, "name"],
				""
			)
		).toEqual({ embeds: [{ fields: [{}] }] });
	});

	test("clearing the message text removes it", () => {
		expect(setText({ content: "hi", embeds: [] }, ["content"], "")).toEqual({ embeds: [] });
	});
});

test("moveAt reorders and ignores moves past the ends", () => {
	const template = { list: ["a", "b", "c"] };

	expect(moveAt(template, ["list"], 0, 2)).toEqual({ list: ["b", "c", "a"] });
	expect(moveAt(template, ["list"], 0, -1)).toBe(template);
});

test("countEmbedText counts what Discord counts toward 6,000", () => {
	expect(
		countEmbedText({
			embeds: [
				{
					title: "ab",
					description: "cde",
					author: { name: "f", url: "https://not.counted" },
					footer: { text: "gh" },
					fields: [{ name: "i", value: "jk" }]
				}
			]
		})
	).toBe(11);
});

test("colours convert both ways and reject anything else", () => {
	expect(colorToHex(0x5865f2)).toBe("#5865f2");
	expect(colorToHex(255)).toBe("#0000ff");
	expect(colorToHex("red")).toBeNull();
	expect(hexToColor("#5865F2")).toBe(0x5865f2);
	expect(hexToColor("5865f2")).toBeNull();
});

test("describePath names where a problem is", () => {
	expect(describePath(["embeds", 0, "fields", 1, "value"])).toBe("Embed 1 › Field 2 › Value");
	expect(describePath(["content"])).toBe("Text");
	expect(describePath(["embeds", 2, "footer", "icon_url"])).toBe("Embed 3 › Footer › Icon");
});

test("clearing the last text inside a condition keeps the condition's part", () => {
	const template = { embeds: [{ $if: "x", $then: { title: "Hi" } }] };

	expect(setText(template, ["embeds", 0, "$then", "title"], "")).toEqual({
		embeds: [{ $if: "x", $then: {} }]
	});
});

test("an empty spot reads as unfinished, not as a mistake", () => {
	const template = { embeds: [{ $if: "", $then: { title: "Hi" } }], content: "x" };

	expect(unfinishedPart(template, ["embeds", 0, "$if"])).toBe(
		"Embed 1 still needs its condition"
	);
	expect(unfinishedPart(template, ["content"])).toBe("");
	expect(unfinishedPart(template, [])).toBe("");
});

test("a part's own settings say what to fill in, and keep other problems as they are", () => {
	const template = { embeds: [{ $if: "", $then: { title: "Hi" } }] };

	expect(partProblemMessage(template, ["embeds", 0, "$if"], "x")).toBe(
		"Write when it shows, or pick Always."
	);
	expect(partProblemMessage(template, ["embeds", 0, "$then", "title"], "Too long")).toBe(
		"Too long"
	);
	expect(isWithin(["embeds", 0, "$if"], ["embeds", 0])).toBe(true);
	expect(isWithin(["embeds", 1], ["embeds", 0])).toBe(false);
});
