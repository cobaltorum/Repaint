import { describe, expect, test } from "bun:test";
import {
	CustomCommandObjectSchema,
	CustomCommandSchema,
	createCustomCommandPreset
} from "@repaint/config";

import { StepTypes } from "@/pages/commands/editor/Fields";
import {
	createStep,
	describeLocation,
	duplicateStep,
	findIssue,
	listBranches,
	matchKeys,
	updateBranch
} from "@/pages/commands/editor/Steps";

const types = StepTypes.flatMap(group => group.types.map(entry => entry.type));
const blank = CustomCommandObjectSchema.parse(createCustomCommandPreset("Blank", "command"));
const withSteps = (steps: unknown[]) => ({ ...blank, steps });

describe("new steps", () => {
	test.each(types)("a new %s step has the shape the schema takes", type => {
		const step = createStep(type, new Set());
		const result = CustomCommandObjectSchema.safeParse(withSteps([step]));
		// A new step leaves who, what, and which blank for the panel to ask; anything else is wrong.
		const wrong = (result.success ? [] : result.error.issues).filter(issue => {
			let value: unknown = step;

			for (const segment of issue.path.slice(2))
				value = (value as Record<string, unknown>)[segment as string];

			return !(value === "" || (Array.isArray(value) && !value.length));
		});

		expect(wrong).toEqual([]);
	});

	test.each(types)("a new %s step only asks for what's left blank", type => {
		const result = CustomCommandSchema.safeParse(withSteps([createStep(type, new Set())]));
		const issues = result.success ? [] : result.error.issues;

		// What a new step can't know yet: who, what, or which, which the panel asks for.
		for (const issue of issues) expect(issue.path.slice(0, 2)).toEqual(["steps", 0]);
	});

	test("a step's results get a free name", () => {
		expect(createStep("GetMember", new Set(["member"])).id).toBe("member_2");
	});
});

describe("branches", () => {
	test.each(types)("each branch of a new %s step points at a list in it", type => {
		const step = createStep(type, new Set());

		for (const branch of listBranches(step)) {
			const marker = [{ type: "Stop", id: null }];
			const updated = updateBranch(step, branch.key, marker);
			let list: unknown = updated;

			for (const segment of branch.key) list = (list as Record<string, unknown>)[segment];
			expect(list).toEqual(marker);
		}
	});

	test("prompts and switches label their branches", () => {
		const labels = listBranches(createStep("Prompt", new Set())).map(branch => branch.label);

		expect(labels).toEqual([
			"When “Confirm” is pressed",
			"When “Cancel” is pressed",
			"When nobody answers in time"
		]);
		expect(
			listBranches({ type: "Switch", cases: [{ values: ["a", 1] }] }).map(
				branch => branch.label
			)
		).toEqual(['When it\'s "a" or 1', "Otherwise"]);
	});
});

describe("findIssue", () => {
	const issues = (key: string) => new Map([[key, "Problem"]]);

	test("keeps a step's own problems, including in its cases and choices", () => {
		expect(findIssue(issues("steps.0.condition"), ["steps", 0])).toBe("Problem");
		expect(findIssue(issues("steps.0.cases.1.values"), ["steps", 0])).toBe("Problem");
		expect(findIssue(issues("steps.0.choices.0.label"), ["steps", 0])).toBe("Problem");
	});

	test("leaves problems in nested steps to those steps", () => {
		for (const key of [
			"steps.0.then.0.condition",
			"steps.0.else.1",
			"steps.0.cases.1.steps.0.user",
			"steps.0.choices.0.steps.0.user",
			"steps.0.expired.0.user"
		])
			expect(findIssue(issues(key), ["steps", 0])).toBeUndefined();
	});

	test("doesn't take a neighbour's problems", () => {
		expect(findIssue(issues("steps.10.user"), ["steps", 1])).toBeUndefined();
	});
});

describe("matchKeys", () => {
	let count = 0;
	const fresh = () => `new-${++count}`;
	const steps = [{ type: "Stop" }, { type: "Wait", delay_ms: 1 }, { type: "Wait", delay_ms: 2 }];
	const first = matchKeys([], steps, fresh);
	const keys = (list: { key: string }[]) => list.map(entry => entry.key);

	test("a cloned list keeps every key", () => {
		expect(keys(matchKeys(first, structuredClone(steps), fresh))).toEqual(keys(first));
	});

	test("an edited step keeps its key", () => {
		const edited = [steps[0], { type: "Wait", delay_ms: 5 }, steps[2]];

		expect(keys(matchKeys(first, edited, fresh))).toEqual(keys(first));
	});

	test("moving, inserting, and removing keep the others' keys", () => {
		const [a, b, c] = keys(first);

		expect(keys(matchKeys(first, [steps[1], steps[0], steps[2]], fresh))).toEqual([b, a, c]);
		expect(keys(matchKeys(first, [steps[0], steps[2]], fresh))).toEqual([a, c]);

		const inserted = keys(
			matchKeys(first, [steps[0], { type: "Stop", id: "x" }, ...steps.slice(1)], fresh)
		);

		expect([inserted[0], inserted[2], inserted[3]]).toEqual([a, b, c]);
		expect(keys(first)).not.toContain(inserted[1]);
	});

	test("identical steps get different keys", () => {
		const twins = keys(matchKeys([], [{ type: "Stop" }, { type: "Stop" }], fresh));

		expect(new Set(twins).size).toBe(2);
	});
});

test("a duplicate renames its results and points at them", () => {
	const step = {
		type: "If",
		id: null,
		condition: "",
		// oxlint-disable-next-line unicorn/no-thenable -- A branch is a list of steps.
		then: [
			{ type: "GetMember", id: "member", user: "executor_id" },
			{ type: "Reply", id: null, template: { content: "{steps.member.name}" } }
		]
	};
	const copy = JSON.stringify(duplicateStep(step, new Set(["member"])));

	expect(copy).toContain('"id":"member_copy"');
	expect(copy).toContain("steps.member_copy.name");
	expect(copy).not.toContain('"id":"member"');
});

test("problems name where they are", () => {
	const command = {
		arguments: [{ name: "target" }],
		// oxlint-disable-next-line unicorn/no-thenable -- A branch is a list of steps.
		steps: [{ type: "If", then: [{ type: "Punish" }] }]
	};

	expect(describeLocation(command, "arguments.0.description")).toBe("Argument target:");
	expect(describeLocation(command, "steps.0.then.0.user")).toBe("Punish step:");
	expect(describeLocation(command, "steps.0.condition")).toBe("If step:");
	expect(describeLocation(command, "cooldown.duration")).toBe("Cooldown:");
});
