/** What the TypeScript version finds in whole configurations, where settings depend on each other. */
import { detection } from "./detection";
import { examples } from "./examples";

type Pick = <T>(items: readonly T[]) => T;

export function recordWhole(config: any, random: () => number, pick: Pick, count: number, passed: Record<string, unknown[]>) {
	const chance = (odds: number) => random() < odds;
	const many = <T>(length: number, make: (index: number) => T) => Array.from({ length }, (_, index) => make(index));
	const guild = examples.guild as any;
	const kinds = ["Words", "Patterns", "Domains"];
	const patterns = ["b[a4]d", "(", "(?=a)", "a{1000}{1000}", "\\p{L}{200}", "(?i)x+", "🦀", "[a-z]{40}", "ok", "\\w{250}"];

	const dictionaries = () => many(pick([1, 2, 4, 6]), index => {
		const type = pick(kinds);
		const length = pick([0, 1, 3, 9, 11, 30, chance(0.4) ? 1_100 : 5]);
		return {
			type, id: `d${index}`, name: pick(["Bad", "bad", "Ｂad", "Links", `List ${index}`]),
			entries: many(length, entry => type === "Patterns" ? (chance(0.4) ? pick(patterns) : `p${entry}${"x".repeat(pick([1, 250]))}`) : `${entry % 1_090}${"w".repeat(pick([1, 1, 100]))}`)
		};
	});
	const uses = () => many(pick([1, 1, 2, 3]), index => `d${index * pick([1, 2]) + pick([0, 0, 1])}`).filter((id, index, all) => all.indexOf(id) === index);
	const trigger = (): any => pick([
		() => ({ type: "Words", word_dictionaries: uses() }),
		() => ({ type: "Regex", pattern_dictionaries: uses(), case_sensitive: chance(0.5) }),
		() => ({ type: "Regex", pattern_dictionaries: uses(), case_sensitive: chance(0.5) }),
		() => ({ type: "Links", domain_dictionaries: uses() }),
		() => ({ type: "Caps", percentage: 50 })
	])();
	const rule = (index: number) => ({
		id: `rule-${index}`, name: `Rule ${index}`, enabled: chance(0.8), triggers: many(pick([1, 2, 3]), trigger),
		actions: pick([[{ type: "Delete" }], [{ type: "AddRoles", roles: ["400000000000000001", "400000000000000002"] }, { type: "SetRoles", roles: [] }], [guild.automod.rules[0].actions[5]]])
	});
	const nameRule = (index: number) => ({ id: `name-${index}`, name: `Names ${index}`, enabled: chance(0.8), triggers: [pick([{ type: "Words", word_dictionaries: uses() }, { type: "Regex", pattern_dictionaries: uses() }])], actions: [{ type: "Rename" }] });
	const flow = (index: number) => ({ id: `flow-${index}`, name: `Flow ${index}`, enabled: chance(0.8), listens: { sources: ["Risk"] }, levels: [{ min_score: 100, steps: pick([[], [{ type: "DeleteContent" }], [{ type: "Infraction", action: pick(["Warn", "Ban", "Kick"]) }]]) }] });

	/** Changes some settings, mostly to ones that passed before. */
	const change = (settings: any, odds: number) => {
		const next: any = { ...settings };
		for (const field of Object.keys(guild).filter(field => !field.startsWith("old_")))
			if (chance(odds)) next[field] = pick(passed[field]!);
		if (chance(odds)) next.dictionaries = dictionaries();
		if (chance(odds))
			next.automod = {
				enabled: chance(0.9), dehoist_names: chance(0.3), rules: many(pick([0, 1, 3, 5, 26]), rule), name_rules: many(pick([0, 1, 4, 7]), nameRule),
				messages: many(pick([0, 51, 53]), index => ({ id: `m${index}`, template: { content: "Hi" } }))
			};
		if (chance(odds))
			next.detection = {
				...detection, enabled: chance(0.8), flows: many(pick([1, 5, 6, 8]), flow),
				plugins: { apps: many(pick([0, 3, 4, 5]), index => ({ id: `app${index}` })) },
				content_analysis: { filter_bypass: { word_dictionaries: uses(), pattern_dictionaries: uses() }, custom_signals: many(pick([0, 10, 12]), index => ({ id: `s${index}`, name: `S${index}`, instructions: "Look." })) }
			};
		if (chance(odds))
			next.commands = {
				custom: many(pick([1, 5, 21]), index => ({ name: `c${index}`, enabled: chance(0.8), steps: [pick([{ type: "DeleteInfraction", infraction: "1", undo: chance(0.5) }, { type: "SetNickname", user: "executor_id" }, { type: "ManageMessage", action: "Pin", message: "null" }, { type: "Punish", action: pick(["Mute", "Unban", "Warn"]), user: "executor_id" }, { type: "If", condition: "true", then: [{ type: "Timeout", user: "executor_id" }] }])] })),
				tables: many(pick([0, 5, 7]), index => ({ name: `t${index}`, entries: many(pick([0, 1, 101, 120]), key => ({ key: `k${key}`, value: "v" })) }))
			};
		if (chance(odds)) next.join_protection = { screen_joins: chance(0.8), screening_action: pick(["None", "AddRoles", "Kick", "Ban"]), screening_roles: ["400000000000000001"], blocked_username_pattern_dictionaries: uses() };
		if (chance(odds)) next.transcripts = { retention_days: pick([null, 7, 14, 30, 60]) };
		if (chance(odds)) next.highlights = { max_patterns: pick([5, 15, 25, 40]) };
		return next;
	};

	const cases = [];
	while (cases.length < count) {
		const saved = change({}, pick([0.1, 0.4]));
		const next = change(saved, pick([0.1, 0.3]));
		const [before, after] = [saved, next].map(settings => config.GuildConfigSchema.safeParse(settings));
		if (!before.success || !after.success) continue;
		const tier = pick([0, 1]);
		const overrides = chance(0.5) ? {} : { automod_name_rules: pick([1, 6, 7]), custom_command_table_entries: 110, unknown: 5 };
		const limits = config.resolveLimits(tier, Object.entries(overrides).map(([key, value]) => ({ key, value })));
		const over = (current?: any) => config.checkTierLimits(after.data, limits, current).map(({ path, message }: any) => ({ path, message }));
		const describe = (found: any[]) => found.map(({ setting, need }) => ({ setting, need }));
		cases.push({
			saved, next, tier, overrides,
			over: [over(), over(before.data)],
			requirements: [config.getSettingRequirements(after.data), config.findNewSettingRequirements(before.data, after.data)].map(describe),
			dictionaries: config.findDictionaryIssues(after.data),
			uses: config.getDictionaryUses(after.data),
			destinations: config.getWebhookDestinations(after.data).map(config.webhooksOf),
			alt: config.findAltPatternProblem(after.data.detection.alt_patterns)
		});
	}
	return cases;
}
