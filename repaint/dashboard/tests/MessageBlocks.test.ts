import { expect, test } from "bun:test";

import {
	blockChoices,
	copyBlock,
	countComponents,
	createComponent,
	isBlocks,
	slug,
	toBlocks,
	toClassic
} from "@/components/message-editor/Blocks";
import { isInsideLoop, variablesInScope } from "@/components/message-editor/Template";

test("switching to the advanced layout turns text into a block and embeds into boxes", () => {
	const { template, dropped } = toBlocks({
		content: "Hello",
		embeds: [{ title: "Title", description: "Body", color: 0xff0000, timestamp: "x" }]
	});

	expect(isBlocks(template)).toBe(true);
	expect(template.content).toBeUndefined();
	expect(template.components).toEqual([
		{ type: 10, content: "Hello" },
		{
			type: 17,
			accent_color: 0xff0000,
			components: [{ type: 10, content: "### Title\nBody" }]
		}
	]);
	expect(dropped).toEqual(["1 embed timestamp"]);
});

test("switching back turns boxes into embeds and keeps rows", () => {
	const row = { type: 1, components: [createComponent(2)] };
	const { template, dropped } = toClassic({
		flags: 32_768,
		components: [
			{ type: 10, content: "Hi" },
			{ type: 17, accent_color: 5, components: [{ type: 10, content: "Inside" }] },
			{ type: 14 },
			row
		]
	});

	expect(isBlocks(template)).toBe(false);
	expect(template.content).toBe("Hi");
	expect(template.embeds).toEqual([{ description: "Inside", color: 5 }]);
	expect(template.components).toEqual([row]);
	expect(dropped).toEqual(["1 Separator"]);
});

test("the add menu explains what can't be added", () => {
	const full = { embeds: Array.from({ length: 10 }, () => ({})) };
	const embed = blockChoices(full, ["components"], []).find(choice => choice.kind === "embed");
	const file = blockChoices({}, ["components"], []).find(choice => choice.kind === "file");

	expect(embed?.disabled).toBe("Discord allows 10 embeds.");
	expect(file?.disabled).toBe("This message sends no files.");
});

test("new and copied buttons get IDs nothing else uses", () => {
	const template = { components: [{ type: 1, components: [createComponent(2)] }] };
	const copy = copyBlock(template.components[0], template) as {
		components: { custom_id: string }[];
	};

	expect(createComponent(2, template).custom_id).toBe("action_1");
	expect(copy.components[0]!.custom_id).not.toBe("action");
	expect(countComponents(template.components)).toBe(2);
	expect(slug("Bug report!")).toBe("bug-report");
});

test("a repeat's item variables are in scope only inside it", () => {
	const definitions = {
		roles: {
			type: "collection",
			description: "",
			example: [],
			items: { name: { type: "string", description: "", example: "" } }
		}
	} as never;
	const template = {
		embeds: [{ $each: "roles", $as: "role", $template: { title: "${role.name}" } }]
	};

	expect(
		Object.keys(variablesInScope(template, definitions, ["embeds", 0, "$template", "title"]))
	).toContain("role.name");
	expect(Object.keys(variablesInScope(template, definitions, ["embeds", 0]))).not.toContain(
		"role.name"
	);
	expect(isInsideLoop(template, ["embeds", 0, "$template", "title"])).toBe(true);
	expect(isInsideLoop(template, ["embeds", 0])).toBe(false);
});
