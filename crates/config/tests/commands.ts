/** Example custom commands, and what the TypeScript version makes of random ones. */

type Pick = <T>(items: readonly T[]) => T;

const say = (content: string) => ({ content });
const role = "400000000000000001";

export const commands = {
	prefixes: ["!", "?"],
	disable_mention_prefix: true,
	ephemeral: true,
	custom: [
		{
			name: "review", description: "Review a member.", enabled: true, aliases: ["check", "look-up"], permissions: ["ModerateMembers"], ephemeral: false,
			delete_input_after: 0, delete_output_after: 5_000,
			messages: {
				cooldown: { template: say("Wait, ${executor_mention}.") }, failed: { response: "command.failed" }, done: { template: say("Done, ${command_name}.") },
				denied: null, expired: { template: say("Too late.") }, not_allowed: null, already_pressed: { response: "command.prompt_already_pressed" }
			},
			cooldown: { scope: "channel", duration: "10s", bypass_roles: [role] },
			arguments: [
				{ name: "member", description: "Who.", type: "member", required: true, messages: { missing: { template: say("Name someone.") }, invalid: null } },
				{ name: "level", description: "How bad.", type: "choice", choices: [{ name: "Low", value: "low" }, { name: "High", value: "high" }], default: "low" },
				{ name: "count", description: "How many.", type: "integer", flag: true, short: "c", min: 1, max: 10 },
				{ name: "topic", description: "What.", type: "string", autocomplete: "faq" },
				{ name: "reason", description: "Why.", type: "text" }
			],
			steps: [
				{ type: "GetInfractions", id: "history", user: "args.member", limit: 5, actions: ["Warn"], include_inactive: false },
				{ type: "GetMember", id: "found", user: "args.member" },
				{
					type: "If", condition: "steps.history.count > 2 && steps.found.found",
					then: [
						{ type: "Punish", id: "ban", action: "Ban", user: "args.member", reason: "${args.reason}", duration: "7d", respond: true, on_error: "continue" },
						{ type: "SetVariable", name: "result", value: '"banned"' }
					],
					else: [{ type: "SetVariable", name: "result", value: "args.level" }]
				},
				{
					type: "Switch", value: "vars.result",
					cases: [{ values: ["low", "high"], steps: [{ type: "Reply", template: say("Fine, ${vars.result}.") }] }],
					default: [{ type: "SendMessage", id: "sent", channel: "channel_id", template: say("${steps.ban.infraction.id}") }, { type: "Stop" }]
				},
				{ type: "ForEach", list: "steps.history.infractions", as: "entry", limit: 3, steps: [{ type: "DirectMessage", user: "args.member", template: say("${entry.title}"), on_error: "continue" }] },
				{ type: "Fail" }
			]
		},
		{
			name: "vote", description: "Hold a vote.",
			steps: [
				{ type: "Lookup", id: "answer", table: "faq", key: "rules" },
				{ type: "Recall", id: "score", scope: "server", key: "score" },
				{ type: "Remember", scope: "member", user: "executor_id", key: "votes", value: "coalesce(number(steps.score.value), 0) + 1", operation: "add" },
				{
					type: "Prompt", id: "ask", template: say("Vote: ${steps.answer.value}"), input: "buttons", allowed: "member", allowed_user: "executor_id", act_as: "executor",
					expires_after_ms: 120_000, ephemeral: true, presses: "many", columns: 2, in_place: true, once_per_member: false,
					choices: [
						{ value: "yes", label: "Yes ${executor_username}", style: "Success", form: { title: "Why?", fields: [{ name: "why", label: "Why", style: "paragraph", required: false, placeholder: "Because", min_length: 0, max_length: 100 }] }, steps: [{ type: "Reply", template: say("${steps.ask.form.why}") }] },
						{ value: "no", label: "No", disabled: "steps.score.found", steps: [{ type: "Forget", key: "${steps.ask.session}" }] }
					],
					expired: [{ type: "Leaderboard", id: "top", key: "votes", order: "lowest", limit: 5 }]
				},
				{ type: "Prompt", id: "menu", input: "menu", placeholder: "Pick", min_choices: 1, max_choices: 2, choices: [{ value: "a", label: "A", description: "First" }, { value: "b", label: "B" }] },
				{ type: "Repeat", condition: "length(steps.menu.choices) > 5", limit: 3, steps: [{ type: "Wait", delay_ms: 500 }] },
				{ type: "Schedule", delay: "1h", steps: [{ type: "ManageMessage", action: "Delete", channel: "channel_id", message: "steps.menu.choice" }] },
				{ type: "AddRoles", user: "steps.menu.user.id", roles: [role] },
				{ type: "RemoveRoles", id: "roles", user: "executor_id", roles: [role], on_error: "continue" },
				{ type: "EditMessage", message: "steps.menu.choice", template: say("Edited") },
				{ type: "UpdateInfraction", id: "changed", infraction: "12", reason: "Late", duration: "" },
				{ type: "DeleteInfraction", infraction: "steps.changed.infraction.id", undo: false },
				{ type: "SetNickname", user: "executor_id", nickname: "${steps.menu.choice}" },
				{ type: "Timeout", user: "executor_id", duration: "10m" }
			]
		}
	],
	tables: [{ name: "faq", description: "Answers", entries: [{ key: "rules", value: "Be kind." }, { key: "Roles", value: "Ask." }] }],
	overrides: {
		ban: { enabled: false, ephemeral: true, delete_input_after: null, delete_output_after: 10_000, aliases: ["hammer", "b"] },
		"Punish Author": { enabled: true },
		review: { enabled: true }
	}
};

const text = ["", "Hi", "  ", "Hello ${executor_mention}", "${args.who}", "${args.why}", "${vars.a} and ${vars.b}", "${steps.one.message.id}", "${nothing}", "${args.count}", "${broken", "7d", "${if:args.why}Yes${else}No${end}"];
const values = [
	"args.who", "args.why", "args.count", "args.sure", "args.kind", "args.kind.name", "args.time", "args.time.ms", "args.where.name", "args.who.mention", "executor_id",
	"vars.a", "vars.b", "vars.c", "steps.one.ok", "steps.one.error", "steps.two.count", "steps.two.infractions", "steps.two.found", "steps.one.choice", "steps.one.choices",
	"steps.two.value", "steps.one.infraction.id", "steps.one.infraction.reason", "steps.two.entries", "steps.one.session", "steps.two.member.id", "item.value", "item.id", "item.rank",
	"1", "2.5", '"a"', "true", "null", 'list("a", "b")', "coalesce(args.count, 0)", "coalesce(vars.a, 1)", "length(vars.b)", "1 / 0", "random(1, 5)", "vars.a + 1", 'vars.b == "a"',
	"args.count > 1", "exists(args.who)", "!args.sure", "pick(vars.c)", "now()", "nothing", "(", "item(steps.one.choices, 1)", "text(vars.a)", "text(steps.two.infractions)"
];

export function recordCommands(config: any, random: () => number, pick: Pick, count: number) {
	const chance = (part: number) => random() < part;
	const some = <T>(most: number, make: () => T): T[] => Array.from({ length: Math.floor(random() * (most + 1)) }, make);
	const value = () => pick(values);
	const id = () => pick(["args.who", "executor_id", "args.why", "channel_id", "steps.one.message.id", '"5"', "null", value()]);
	const name = () => pick(["a", "b", "c", "a", "b"]);
	const list = () => pick(["steps.two.infractions", "steps.one.choices", "steps.one.infractions", "vars.c", "steps.seven.entries", "vars.a", "nothing"]);
	const template = () => chance(0.85) ? say(pick(text)) : { embeds: [{ title: pick(text), description: "Text", fields: [{ name: "A", value: pick(text) }] }] };
	const key = () => pick(["score", "${args.why}", "${vars.b}", " rules ", "Roles"]);

	const makers: Record<string, (depth: number) => any> = {
		Reply: () => ({ template: template() }),
		SendMessage: () => ({ channel: id(), template: template() }),
		Fail: () => ({ template: template() }),
		Stop: () => ({}),
		SetVariable: () => ({ name: name(), value: value() }),
		If: depth => ({ condition: value(), then: steps(depth), else: steps(depth) }),
		Switch: depth => ({
			value: value(), cases: [1, ...some(1, () => 1)].map(() => ({ values: [1, ...some(2, () => 1)].map(() => pick(["a", "b", 1, 2.5, 3, true, "true"])), steps: steps(depth) })), default: steps(depth)
		}),
		GetMember: () => ({ user: id() }),
		GetInfractions: () => ({ user: id() }),
		Punish: () => ({ action: pick(["Warn", "Mute", "Kick", "Unban"]), user: id(), reason: pick(text), duration: pick(["", "", "1h", " ", "${args.time}"]) }),
		AddRoles: () => ({ user: id(), roles: [role] }),
		RemoveRoles: () => ({ user: id(), roles: [role, role] }),
		DirectMessage: () => ({ user: id(), template: template() }),
		ManageMessage: () => ({ action: pick(["Pin", "Unpin", "Delete"]), message: id() }),
		UpdateInfraction: () => ({ infraction: value(), reason: pick(text) }),
		DeleteInfraction: () => ({ infraction: pick(["1", value()]) }),
		SetNickname: () => ({ user: id(), nickname: pick(text) }),
		Timeout: () => ({ user: id(), duration: pick(text) }),
		Wait: () => ({ delay_ms: pick([100, 1_250, 10_000]) }),
		Prompt: depth => ({
			template: template(), input: pick(["buttons", "buttons", "menu"]), presses: pick(["once", "many"]), columns: pick([1, 5, 5]), allowed: pick(["executor", "member"]), allowed_user: id(),
			min_choices: pick([1, 1, 2]), max_choices: pick([1, 1, 2]),
			choices: Array.from({ length: pick([1, 2, 2, 3, 6]) }, (_, index) => ({
				value: chance(0.95) ? `c${index}` : "c0", label: pick(["Yes", "No", "${vars.b}", "${args.who}", "${steps.one.choice}"]), description: chance(0.8) ? "" : pick(text),
				disabled: chance(0.75) ? "" : value(),
				form: chance(0.85) ? null : { title: "Form", fields: [{ name: "why", label: "Why" }, { name: pick(["who", "who", "why"]), label: "Who" }] },
				steps: chance(0.6) ? [] : steps(depth)
			})),
			expired: chance(0.7) ? [] : steps(depth)
		}),
		EditMessage: () => ({ message: id(), template: template() }),
		Lookup: () => ({ table: pick(["faq", "faq", "none"]), key: pick([key(), ""]), random: chance(0.4) }),
		Remember: () => ({ key: key(), value: value(), operation: pick(["set", "add"]) }),
		Recall: () => ({ key: key() }),
		Forget: () => ({ key: key() }),
		Schedule: depth => ({ delay: "1h", steps: steps(depth) }),
		Repeat: depth => ({ condition: value(), limit: pick([1, 3, 50]), steps: steps(depth) }),
		Leaderboard: () => ({ key: key() }),
		ForEach: depth => ({ list: list(), as: pick(["item", "item", "vars"]), limit: pick([1, 2, 10]), steps: steps(depth) })
	};
	const nested = ["If", "Switch", "Prompt", "Schedule", "Repeat", "ForEach"];
	const plain = Object.keys(makers).filter(type => !nested.includes(type) && !["Stop", "Fail"].includes(type));
	const step = (depth: number): any => {
		const type = chance(0.05) ? pick(["Stop", "Fail"]) : depth > 0 && chance(0.4) ? pick(nested) : chance(0.3) ? "SetVariable" : pick(plain);
		return { type, id: chance(0.4) ? pick(["one", "two", "one", "two", "three", "four", "five", "six"]) : null, ...makers[type]!(depth - 1) };
	};
	const steps = (depth: number): any[] => some(3, () => step(depth));
	const argument = (type: string, name: string): any => ({
		name, type, description: "About it.", required: chance(0.3), flag: type !== "text" && chance(0.1), short: null, min: null, max: null,
		choices: type === "choice" ? [{ name: "One", value: "a" }, { name: "Two", value: "b" }] : [], default: null
	});
	const command = () => ({
		name: "try",
		arguments: [
			argument(pick(["user", "member"]), "who"), argument(pick(["integer", "number"]), "count"), argument("boolean", "sure"), argument("choice", "kind"),
			argument("duration", "time"), argument(pick(["channel", "role"]), "where"), argument(pick(["string", "text"]), "why")
		].sort((left, right) => Number(right.required) - Number(left.required)),
		steps: [
			...(chance(0.6) ? [{ type: "GetInfractions", id: "two", user: "executor_id" }, { type: "SetVariable", name: "c", value: 'list("a", "b", "a")' }] : []),
			...(chance(0.3) ? [{ type: "Leaderboard", id: "seven", key: "score" }] : []),
			step(2), ...steps(3)
		]
	});
	/** Takes out steps with problems until the rest can run. */
	const mend = (made: any): any => {
		for (let turn = 0; turn < 60; turn++) {
			const result = config.CustomCommandSchema.safeParse(made);
			if (result.success) return made;
			const { path } = result.error.issues[0];
			const start = path.lastIndexOf("steps");
			let list = made;
			let at = -1;
			for (let index = 0; index < path.length; index++) {
				if (Array.isArray(list) && list[path[index]]?.type && path[index - 1] !== "arguments") at = index;
				list = list?.[path[index]];
			}
			if (start === -1 || at === -1) return made;
			path.slice(0, at).reduce((value: any, part: any) => value[part], made).splice(path[at], 1);
		}
		return made;
	};

	const tables = [{ name: "faq", description: "", entries: [{ key: "Rules", value: "Be kind." }, { key: "roles", value: "Ask." }] }];
	const typed: Record<string, string[]> = {
		who: ["<@123456789012345678>", "Ada", "123456789012345678901234"], count: ["3", " 0x10 ", "abc", "1.5"], sure: ["YES", "no"], kind: ["a", "b"],
		time: ["7d", "permanent", "soon"], where: ["<#234567890123456789>"], why: ["a", "Roles", "  because  "]
	};
	const presets = config.CustomCommandPresetNames.map((preset: string) => config.createCustomCommandPreset(preset, "preset"));
	const cases = [];
	while (cases.length < count / 2) {
		const made: any = cases.length < 2 ? commands.custom[cases.length]! : cases.length < 2 + presets.length ? presets[cases.length - 2] : chance(0.25) ? command() : mend(command());
		const args = Object.fromEntries(Object.entries(typed).filter(() => chance(0.5)).map(([name, options]) => [name, pick(options)]));
		const presses = Object.fromEntries(some(4, () => [`steps.${Math.floor(random() * 3)}#${pick([1, 2])}`, pick([0, 1, 2, 9])]));
		const input = { args, tables, presses };
		const found = { command: made, input, ...run(config, made, input) };
		if (!/\\ud[89a-f]/i.test(JSON.stringify(found))) cases.push(found);
	}

	return {
		cases,
		presets: Object.fromEntries(config.CustomCommandPresetNames.map((preset: string, index: number) => [preset, presets[index]])),
		responses: Object.fromEntries(config.CustomCommandMessageKinds.map((kind: string) => [kind, config.listCustomCommandMessageResponses(kind)])),
		done: config.CustomCommandDoneTemplate,
		built_in: config.BuiltInCommandDefinitions,
		variables: commands.custom.map(command => {
			const { scopes } = config.analyzeCustomCommand(config.CustomCommandSchema.parse(command));
			return [command, scopes.get(`steps.${command.steps.length}`)];
		})
	};
}

function run(config: any, command: any, input: any) {
	const parsed = config.CustomCommandSchema.safeParse(command);
	const shape = config.CustomCommandObjectSchema.safeParse(command);
	const base = config.CustomCommandBaseVariableDefinitions;
	const issues = parsed.success ? null : parsed.error.issues.map((issue: any) => ({ path: issue.path, message: issue.message }));
	if (!shape.success) return { issues };

	const scopes = Object.fromEntries([...config.analyzeCustomCommand(shape.data).scopes].map(([path, scope]: any) => [
		path,
		Object.entries(scope).filter(([name, definition]: any) => JSON.stringify(base[name]) !== JSON.stringify(definition)).map(([name, { type, nullable }]: any) => `${name} ${type}${nullable && type !== "collection" ? "?" : ""}`)
	]));
	const kept = { random: Math.random, now: Date.now };
	let seed = 1;
	Math.random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
	Date.now = () => 1_767_225_600_000;
	let test;
	try {
		test = config.simulateCustomCommand(shape.data, input);
	} catch (error: any) {
		// It can't finish a test where a message gets a value it doesn't take.
		test = { outcome: "Errored", reason: error.message };
	}
	Math.random = kept.random;
	Date.now = kept.now;
	return { issues, scopes, test };
}
