import { describe, expect, test } from "bun:test";
import { PAGE_SECTIONS, findPage, isSubpage } from "@/lib/Pages";

describe("settings search sections", () => {
	test("each one opens a subpage of a real page", () => {
		for (const [page, sections] of Object.entries(PAGE_SECTIONS)) {
			expect(findPage(page)).toBeDefined();

			for (const section of sections) expect(isSubpage(page, [section.path])).toBe(true);
		}
	});
});
