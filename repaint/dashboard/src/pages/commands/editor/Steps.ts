import type { CustomCommandStepType } from "@repaint/config";

import { isObject, stepLabel, type DraftObject, type IssueMap } from "./Fields";

/**
 * Where something sits in the command, such as ["steps", 2, "then", 0].
 */
export type CommandPath = readonly (string | number)[];

/**
 * A step list's keys after it changed, so each step keeps its key and doesn't replay its entrance.
 * The draft is cloned on every change, so steps are matched by content rather than identity: an
 * unchanged step finds its old key, and when the list kept its length, an edited one keeps the key
 * at its position. Anything left is new.
 */
export function matchKeys(
	previous: readonly { readonly json: string; readonly key: string }[],
	steps: readonly unknown[],
	createKey: () => string
): { json: string; key: string }[] {
	const unused = new Set(previous.map(entry => entry.key));
	const next = steps.map(step => {
		const json = JSON.stringify(step);
		const match = previous.find(entry => entry.json === json && unused.has(entry.key));

		if (match) unused.delete(match.key);

		return { json, key: match?.key ?? "" };
	});

	for (const [index, entry] of next.entries()) {
		if (entry.key) continue;

		const same = steps.length === previous.length ? previous[index]?.key : undefined;

		entry.key = same && unused.has(same) ? same : createKey();
		unused.delete(entry.key);
	}

	return next;
}

/**
 * Names the part of a command a problem is in, such as "Punish step:".
 */
export function describeLocation(command: DraftObject, path: string): string {
	const segments = path.split(".");

	if (segments[0] === "arguments") {
		const argument = (command.arguments as unknown[] | undefined)?.[Number(segments[1])];

		return isObject(argument) ? `Argument ${String(argument.name)}:` : "Arguments:";
	}

	if (segments[0] !== "steps")
		return `${segments[0]![0]!.toUpperCase()}${segments[0]!.slice(1)}:`;

	// The deepest step on the path is the one the problem belongs to.
	let current: unknown = command;
	let step: DraftObject | null = null;

	for (const segment of segments) {
		current =
			isObject(current) || Array.isArray(current)
				? (current as Record<string, unknown>)[segment]
				: undefined;

		if (isObject(current) && typeof current.type === "string") step = current;
	}

	return step ? `${stepLabel(String(step.type))} step:` : "Steps:";
}

/**
 * The step lists inside a step, each with what decides when it runs.
 */
export function listBranches(
	step: DraftObject
): { label: string; key: readonly (string | number)[]; steps: readonly unknown[] }[] {
	const list = (value: unknown) => (Array.isArray(value) ? value : []);

	switch (step.type) {
		case "If":
			return [
				{ label: "Then", key: ["then"], steps: list(step.then) },
				{ label: "Otherwise", key: ["else"], steps: list(step.else) }
			];
		case "Switch": {
			const cases = list(step.cases) as DraftObject[];

			return [
				...cases.map((entry, index) => {
					const values = list(entry.values);

					return {
						label: values.length
							? `When it's ${values.map(value => JSON.stringify(value)).join(" or ")}`
							: "When it's …",
						key: ["cases", index, "steps"],
						steps: list(entry.steps)
					};
				}),
				{ label: "Otherwise", key: ["default"], steps: list(step.default) }
			];
		}
		case "Prompt":
			return [
				...(list(step.choices) as DraftObject[]).map((choice, index) => ({
					label: `When “${String(choice.label || `Option ${index + 1}`)}” is ${step.input === "menu" ? "chosen" : "pressed"}`,
					key: ["choices", index, "steps"] as (string | number)[],
					steps: list(choice.steps)
				})),
				{
					label:
						step.presses === "many"
							? "When it closes, then the command continues"
							: "When nobody answers in time",
					key: ["expired"],
					steps: list(step.expired)
				}
			];
		case "Schedule":
			return [
				{
					label: `After ${String(step.delay || "…")}`,
					key: ["steps"],
					steps: list(step.steps)
				}
			];
		case "ForEach":
			return [
				{
					label: `For each ${String(step.as || "item")} of ${String(step.list || "…")}`,
					key: ["steps"],
					steps: list(step.steps)
				}
			];
		case "Repeat":
			return [
				{
					label: `While ${String(step.condition || "…")}, up to ${String(step.limit ?? 10)} times`,
					key: ["steps"],
					steps: list(step.steps)
				}
			];
		default:
			return [];
	}
}

/**
 * Replaces one step list inside a step.
 */
export function updateBranch(
	step: DraftObject,
	key: readonly (string | number)[],
	steps: unknown[]
): DraftObject {
	if (key.length === 1) return { ...step, [key[0]!]: steps };

	const [field, index] = key as [string, number];
	const entries = Array.isArray(step[field]) ? (step[field] as unknown[]) : [];

	return {
		...step,
		[field]: entries.map((entry, position) =>
			position === index && isObject(entry) ? { ...entry, steps } : entry
		)
	};
}

/**
 * The first problem in a step itself, leaving problems inside its branches to their own steps.
 */
export function findIssue(issues: IssueMap, path: CommandPath): string | undefined {
	const prefix = path.join(".");

	for (const [key, message] of issues) {
		if (key === prefix) return message;

		const rest = key.startsWith(`${prefix  }.`) ? key.slice(prefix.length + 1) : null;

		if (
			rest !== null &&
			!/^(then|else|default|steps|expired|(cases|choices)\.\d+\.steps)(\.|$)/.test(rest)
		)
			return message;
	}

	return undefined;
}

/**
 * Every step name in a command, nested steps included.
 */
export function collectStepIds(steps: unknown): Set<string> {
	const ids = new Set<string>();

	const visit = (list: unknown) => {
		if (!Array.isArray(list)) return;

		for (const step of list) {
			if (!isObject(step)) continue;
			if (typeof step.id === "string" && step.id) ids.add(step.id);

			for (const field of ["then", "else", "default", "steps", "expired"])
				visit(step[field]);
			for (const field of ["choices", "cases"])
				if (Array.isArray(step[field]))
					for (const entry of step[field] as unknown[])
						if (isObject(entry)) visit(entry.steps);
		}
	};

	visit(steps);

	return ids;
}

/**
 * Copies a step and the steps inside it, renaming their results so they stay unique, and pointing
 * the copy's references at its own results.
 */
export function duplicateStep(step: DraftObject, usedIds: ReadonlySet<string>): DraftObject {
	let source = JSON.stringify(step);
	const taken = new Set(usedIds);
	const names = [...source.matchAll(/"id":"([a-z][a-z0-9_]*)"/g)].map(match => match[1]!);

	for (const name of names) {
		let copy = `${name}_copy`;

		for (let index = 2; taken.has(copy); index++) copy = `${name}_copy_${index}`;
		taken.add(copy);

		source = source
			.replaceAll(`"id":"${name}"`, `"id":"${copy}"`)
			.replaceAll(`steps.${name}.`, `steps.${copy}.`);
	}

	return JSON.parse(source) as DraftObject;
}

/**
 * A new step of a type, with sensible defaults and a free name when it has results.
 */
export function createStep(type: CustomCommandStepType, usedIds: ReadonlySet<string>): DraftObject {
	const freeId = (base: string) => {
		let id = base;

		for (let index = 2; usedIds.has(id); index++) id = `${base}_${index}`;

		return id;
	};
	const onError = "fail";

	switch (type) {
		case "Reply":
			return { type, id: null, template: { content: "Done." }, ephemeral: null };
		case "SendMessage":
			return { type, id: null, channel: "channel_id", template: { content: "Hello!" } };
		case "DirectMessage":
			return {
				type,
				id: null,
				user: "executor_id",
				template: { content: "Hello!" },
				on_error: onError
			};
		case "EditMessage":
			return {
				type,
				id: null,
				channel: "channel_id",
				message: "",
				template: { content: "Updated." },
				on_error: onError
			};
		case "ManageMessage":
			return {
				type,
				id: null,
				action: "Delete",
				channel: "channel_id",
				message: "",
				on_error: onError
			};
		case "Fail":
			return {
				type,
				id: null,
				template: { content: "This command can't run like that." }
			};
		case "Stop":
			return { type, id: null };
		case "Prompt":
			return {
				type,
				id: freeId("choice"),
				template: { content: "Are you sure?" },
				input: "buttons",
				placeholder: "",
				min_choices: 1,
				max_choices: 1,
				choices: [
					{
						value: "confirm",
						label: "Confirm",
						style: "Success",
						description: "",
						disabled: "",
						form: null,
						steps: []
					},
					{
						value: "cancel",
						label: "Cancel",
						style: "Secondary",
						description: "",
						disabled: "",
						form: null,
						steps: [{ type: "Stop", id: null }]
					}
				],
				allowed: "executor",
				allowed_user: "executor_id",
				act_as: "presser",
				expires_after_ms: 600_000,
				ephemeral: null,
				presses: "once",
				once_per_member: true,
				columns: 5,
				in_place: false,
				expired: []
			};
		case "Wait":
			return { type, id: null, delay_ms: 2_000 };
		case "Schedule":
			return { type, id: null, delay: "1h", steps: [] };
		case "SetVariable":
			return { type, id: null, name: freeId("value"), value: "" };
		case "If":
			// oxlint-disable-next-line unicorn/no-thenable -- A branch is a list of steps.
			return { type, id: null, condition: "", then: [], else: [] };
		case "Switch":
			return {
				type,
				id: null,
				value: "",
				cases: [{ values: [], steps: [] }],
				default: []
			};
		case "ForEach":
			return { type, id: null, list: "", as: "item", limit: 10, steps: [] };
		case "Repeat":
			return { type, id: null, condition: "", limit: 10, steps: [] };
		case "Leaderboard":
			return { type, id: freeId("ranking"), key: "", order: "highest", limit: 10 };
		case "GetMember":
			return { type, id: freeId("member"), user: "executor_id" };
		case "GetInfractions":
			return {
				type,
				id: freeId("history"),
				user: "executor_id",
				limit: 10,
				actions: [],
				include_inactive: true
			};
		case "Lookup":
			return { type, id: freeId("entry"), table: "", key: "", random: false };
		case "Remember":
			return { type, id: null, scope: "member", user: "executor_id", key: "", value: "" };
		case "Recall":
			return { type, id: freeId("stored"), scope: "member", user: "executor_id", key: "" };
		case "Forget":
			return { type, id: null, scope: "member", user: "executor_id", key: "" };
		case "Punish":
			return {
				type,
				id: freeId("punishment"),
				action: "Warn",
				user: "",
				reason: "",
				duration: "",
				respond: true,
				on_error: onError
			};
		case "Timeout":
			return { type, id: null, user: "", duration: "10m", on_error: onError };
		case "UpdateInfraction":
			return {
				type,
				id: null,
				infraction: "",
				reason: "",
				duration: "",
				on_error: onError
			};
		case "DeleteInfraction":
			return { type, id: null, infraction: "", undo: true, on_error: onError };
		case "AddRoles":
		case "RemoveRoles":
			return { type, id: null, user: "executor_id", roles: [], on_error: onError };
		case "SetNickname":
			return { type, id: null, user: "executor_id", nickname: "", on_error: onError };
	}
}
