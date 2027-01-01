/** Example AI Auto Moderation settings, and what the TypeScript version makes of random flows. */

type Pick = <T>(items: readonly T[]) => T;

const id = (number: number) => `4000000000000000${String(number).padStart(2, "0")}`;
const webhook = { url: "https://discord.com/api/webhooks/1/token", channel_id: id(1) };
const signal = { id: "drama", name: "Drama", instructions: "Look for arguments." };

const flow = {
	id: "main", name: "Main", enabled: true,
	listens: { sources: ["Content", "Report"], kinds: ["repaint.risk.join_wave", "own.app.raid"] },
	case_subject: "member", threshold: 80, strong_weight: 50, min_kinds: 3, band_width: 25,
	on_signal: [
		{ type: "If", condition: 'contains(member.roles, "1") || signal.fallback', then: [{ type: "Ignore" }] },
		{ type: "Switch", value: "signal.kind", cases: [{ values: ["repaint.risk.join_wave", 1, true], steps: [{ type: "Route", flow: "second" }] }], default: [{ type: "Stop" }] }
	],
	on_review: { confirmed: [{ type: "Notify" }], false_positive: [{ type: "Log" }] },
	levels: [
		{
			min_score: 80, review: "manual",
			steps: [
				{ type: "SetVariable", name: "risky", value: "case.score * 2" },
				{ type: "If", condition: "vars.risky > 200 && case.is_new", then: [{ type: "AskJev", signal: "drama", messages: 5 }], else: [{ type: "Escalate" }] },
				{ type: "Notify" }, { type: "DeleteContent" }
			]
		},
		{ min_score: 200, review: "automatic", steps: [{ type: "Infraction", action: "Mute", duration: "1h", reason: "Spam" }, { type: "Infraction", action: "Kick" }].slice(0, 1) },
		{ min_score: 300, steps: [{ type: "Close" }] }
	],
	safety: { min_action_confidence: 0.75, act_on_fallback: true }, overflow: "close_automatically"
};

export const detection = {
	enabled: true, reviewer_roles: [id(1)], punishment_cooldown_ms: 0, statistics_days: 30,
	plugins: {
		quiet_after_minutes: 30,
		apps: [
			{ id: "guard", kinds: [{ kind: "guard.raid", label: "Raid", weight: 30, min_confidence: 0.5, expires_after: "7d" }, { kind: "guard.spam", label: "Spam", weight: 0 }] },
			{ id: "own.app", name: "Ours", kinds: [{ kind: "own.app.raid", label: "Raid", weight: 100 }] }
		]
	},
	alerts: { webhook, mention_roles: [id(2)], mention_again: "band" },
	content_analysis: {
		enabled: true, reuse_results: true, image_backup: true, gate_sensitivity: "strict", priority_threshold: 3.5, priority_half_life_days: 14,
		skipped_storage_percent: 10, sampling: true, rescan_edits: true, rescan_hot_channels: true, rescans_per_member: 5,
		include_channels: [id(3)], exclude_channels: [id(4)], immune_roles: [id(5)],
		context: { recent_messages: 0, reply_chain: 6, earlier_flagged: 2, characters: 250 },
		media_when: "member.joined_hours < 24",
		filter_bypass: { enabled: true, cutoff: 1.5, use_automod_rules: true, word_dictionaries: ["bad-words"], pattern_dictionaries: ["patterns"], ask_when: 'channel.id != "1"' },
		custom_signals: [
			{ ...signal, enabled: false, cutoff: 3, weight: 40, min_confidence: 0.3, expires_after: "2d", ask_when: "length(member.roles) == 0", only_when_asked: true, reads: "both" },
			{ ...signal, id: "names", name: "Names", reads: "accounts" }
		]
	},
	report_signals: true,
	risk_analysis: {
		cooldown_minutes: 5, young_account: { enabled: true, younger_than_days: 7 },
		banned_name: { enabled: true, alike_percent: 70, banned_within_days: 60, compare_avatars: true, avatar_alike_percent: 95, avatar_alone_percent: 50 },
		quick_return: { enabled: true, within_days: 3 }, linked_banned: { enabled: true }, join_wave: { enabled: true, joins: 20, within_seconds: 30 },
		copy_paste: { enabled: true, members: 4, joined_within_hours: 48 }, mass_mention: { enabled: true, mentions: 10 },
		channel_spike: { enabled: true, messages_per_minute: 50, times_usual: 5 }, flag_surge: { enabled: true, signals: 10, within_minutes: 10 },
		hostile_channel: { enabled: true, mean_score: 0.55, messages: 30, samples_per_minute: 10 }, name_rule: { enabled: true }, join_screen: { enabled: true },
		peaks: { webhook, mention_roles: [id(6)], repeat_after_minutes: 30 }
	},
	account_content: { surfaces: { username: true, avatar: true, custom_status: true }, scan_share_percent: 10, history_days: 30, reuse_images: true },
	alt_patterns: [
		{ id: "alts", name: "Alts", pattern: "(?P<main>\\d+) is an alt of (?P<alt>\\d+)", senders: [id(7)], channel_id: id(8), enabled: false },
		{ id: "other", name: "Other", pattern: "(?=a)", senders: [id(7)] }
	],
	live: { hot_signals_5m: 3, hot_signals_15m: 9 },
	signals: { "repaint.content.openai": { enabled: false, weight: 10, min_confidence: 0.2, expires_after: "3h" }, "repaint.risk.join_wave": {} },
	flows: [flow, { id: "second", name: "Second", listens: { sources: ["Risk"] }, levels: [{ min_score: 100, steps: [{ type: "Route", flow: "third" }] }] }, { id: "third", name: "Third", listens: { sources: ["Plugin"] } }]
};

export function recordDetection(config: any, random: () => number, pick: Pick, count: number) {
	const chance = (odds: number) => random() < odds;
	const some = <T>(most: number, make: () => T) => Array.from({ length: Math.floor(random() * (most + 1)) }, make);
	const strip = (issues: any[]) => issues.map(({ path, message }) => ({ path, message }));
	const names = ["a", "b", "c"];
	const value = () => pick([
		"signal.confidence", "signal.confidence > 0.5", "signal.kind", "signal.source", "signal.fallback", "signal.channel_id", "signal.category_id", "member.roles", "member.is_member", "member.account_age_hours",
		"member.joined_hours > 5", "member.active_infractions", "case.score", "case.score > 100", "case.kinds", "case.is_new", "case.signals", "length(case.kinds) == 2", "vars.a", "vars.b", "vars.c",
		"vars.a > 1", "coalesce(vars.a, 0) + 1", "coalesce(vars.b, \"x\")", "1", "2.5", '"a"', "true", "null", "1 / 0", "case.score / (case.signals - 2)", "now()", "random()", "nothing", "1 +", 'contains(member.roles, "1")', "vars.b == null", "if(vars.c, 1, 2)"
	]);
	const step = (depth: number): any => {
		const type = pick(["If", "If", "Switch", "SetVariable", "SetVariable", "SetVariable", "Stop", "Ignore", "Close", "Escalate", "Route", "DeleteContent", "Infraction", "Notify", "Log", "AskJev"]);
		if (depth === 0 && (type === "If" || type === "Switch")) return { type: "Notify" };
		const made: Record<string, () => any> = {
			If: () => ({ condition: value(), then: steps(depth - 1), else: steps(depth - 1) }),
			Switch: () => ({ value: value(), cases: [1, ...some(2, () => 1)].map(() => ({ values: [1, ...some(1, () => 1)].map(() => pick([1, 2.5, "a", "Content", true, false, 2])), steps: steps(depth - 1) })), default: steps(depth - 1) }),
			SetVariable: () => ({ name: pick(names), value: value() }),
			Route: () => ({ flow: pick(["one", "two", "three", "four", "none"]) }),
			Infraction: () => ({ action: pick(["Warn", "Mute", "Kick", "Ban"]), duration: pick([null, null, "1h", "30d", "soon", "-1h", "permanent"]) }),
			AskJev: () => ({ signal: pick(["x", "y"]) })
		};
		return { type, ...made[type]?.() };
	};
	const steps = (depth: number): any[] => some(3, () => step(depth));
	const makeFlow = (id: string) => ({
		id, name: `Flow ${id}`, listens: { sources: ["Content"] }, case_subject: chance(0.8) ? "member" : "signal",
		on_signal: steps(2), on_review: chance(0.5) ? {} : { confirmed: steps(1), false_positive: steps(1) },
		levels: some(2, () => 1).map((_, index) => ({ min_score: 100 + index * 50, steps: steps(3) }))
	});
	const facts: Record<string, () => any> = {
		"signal.kind": () => pick(["a", "repaint.risk.join_wave"]), "signal.source": () => pick(["Content", "Risk"]), "signal.confidence": () => pick([0, 0.5, 1]), "signal.fallback": () => chance(0.5), "signal.channel_id": () => pick(["", "5"]),
		"signal.category_id": () => "", "member.account_age_hours": () => 2.5, "member.is_member": () => chance(0.5), "member.joined_hours": () => pick([1, 10]), "member.roles": () => pick([[], ["1"], ["2", "1"]]), "member.active_infractions": () => pick([0, 1, 2]),
		"case.score": () => pick([100, 150.5]), "case.signals": () => pick([1, 2]), "case.kinds": () => ["a", "b"], "case.is_new": () => chance(0.5)
	};
	/** Takes out steps with problems until the rest can run. */
	const mend = (made: any) => {
		for (let turn = 0; turn < 80; turn++) {
			const result = config.DetectionFlowSchema.safeParse(made);
			if (result.success) return made;
			const { path } = result.error.issues[0];
			let found: any = made;
			let at = -1;
			for (let index = 0; index < path.length; index++) {
				if (Array.isArray(found) && found[path[index]]?.type) at = index;
				found = found?.[path[index]];
			}
			if (at === -1) return made;
			path.slice(0, at).reduce((value: any, part: any) => value[part], made).splice(path[at], 1);
		}
		return made;
	};
	const describe = (scope: any) => Object.entries(scope).map(([name, { type, nullable }]: any) => `${name} ${type}${nullable && type !== "collection" ? "?" : ""}`).filter(name => name.startsWith("vars."));
	const outside = (run: () => any) => {
		const kept = { random: Math.random, now: Date.now };
		let seed = 1;
		Math.random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
		Date.now = () => 1_767_225_600_000;
		try { return run(); } finally { Object.assign(Math, { random: kept.random }); Date.now = kept.now; }
	};

	/** Flows at the limits, which random ones don't reach. */
	const deep = (levels: number): any[] => [{ type: "If", condition: "true", then: levels ? deep(levels - 1) : [], else: levels === 1 ? [{ type: "Escalate" }] : [] }];
	const limits = [deep(7), deep(8), deep(10), [...Array.from({ length: 20 }, () => ({ type: "If", condition: "true", then: Array.from({ length: 5 }, () => ({ type: "SetVariable", name: "a", value: "1" })) }))]];
	const edges = [flow, ...limits.map(steps => ({ id: "one", name: "One", listens: { sources: ["Risk"] }, levels: [{ min_score: 100, steps }] }))];

	const cases = [];
	while (cases.length < count / 2) {
		const made: any = edges[cases.length] ?? (chance(0.3) ? makeFlow("one") : mend(makeFlow("one")));
		const values = Object.fromEntries(Object.entries(facts).filter(() => chance(0.85)).map(([name, make]) => [name, make()]));
		const parsed = config.DetectionFlowSchema.safeParse(made);
		if (!parsed.success) {
			cases.push({ flow: made, values, issues: strip(parsed.error.issues) });
			continue;
		}
		const found = config.analyzeFlow(parsed.data);
		const run = (steps: any) => outside(() => config.runFlowSteps(steps, values));
		cases.push({
			flow: made, values,
			scopes: Object.fromEntries([...found.scopes].map(([path, scope]: any) => [path, describe(scope)])),
			reads: [...found.reads].sort(), routes: found.routes,
			runs: [found.arrival, ...found.levels, found.verdicts.confirmed, found.verdicts.false_positive].map(run)
		});
	}

	const routed = Array.from({ length: Math.ceil(count / 4) }, () => {
		const subject = chance(0.8);
		const flows = ["one", "two", "three", "four", "five"].slice(0, pick([2, 3, 4, 5])).map((id, index, all) => ({
			id: chance(0.97) ? id : "one", name: id, listens: { sources: ["Risk"] }, case_subject: subject || chance(0.5) ? "member" : "signal",
			on_signal: some(2, () => ({ type: "If", condition: "signal.fallback", then: [{ type: "Route", flow: chance(0.9) ? (all[index + pick([1, 1, 2])] ?? "one") : pick(["one", "two", "three", "four", "five", "none"].slice(0, pick([3, 5, 5, 5, 6]))) }] })),
			levels: chance(0.6) ? [] : [{ min_score: 100, steps: [{ type: "Route", flow: all[index + 1] ?? "one" }] }]
		}));
		const parsed = config.DetectionConfigSchema.safeParse({ flows });
		return { flows, issues: parsed.success ? null : strip(parsed.error.issues) };
	});

	const switches = Array.from({ length: Math.ceil(count / 4) }, () => {
		const flows = ["one", "two", "content", "risk"].filter(() => chance(0.4)).map(id => ({
			id, name: id, enabled: chance(0.7),
			listens: { sources: pick([["Content"], ["Risk"], ["Report"]]), kinds: pick([[], ["repaint.content.custom.a"], ["repaint.risk.join_wave"], ["repaint.content.image_backup"], ["repaint.content.image_backup", "repaint.content.image_unchecked"]]) }
		}));
		const settings = { enabled: true, flows };
		const parsed = config.DetectionConfigSchema.parse(settings);
		const limit = pick([0, 1, 2, 3, 5]);
		const enabled = chance(0.8);
		const check = pick(config.BUILT_IN_RISK_KINDS as any[]).check;
		const risk = config.setRiskCheck(parsed, check, enabled, limit);
		return {
			settings, limit, enabled, check, risk,
			hears: config.hearsRiskCheck(risk ?? parsed, check, limit),
			content: config.setContentScanning(parsed, enabled, limit),
			images: config.setImageBackup(parsed, enabled, limit)
		};
	});

	/** Cases of every shape, decided on by flows that pass. */
	const NOW = 1_767_225_600_000;
	const passing = cases.filter((found: any) => !found.issues).map((found: any) => found.flow);
	const levelSteps = () => [
		...(chance(0.15) ? [{ type: "If", condition: pick(["member.is_member", "signal.category_id == \"\"", "case.score > 150", "1 / 0"]), then: [{ type: pick(["Close", "Escalate", "Notify"]) }] }] : []),
		...some(3, () => pick([{ type: "Infraction", action: "Ban" }, { type: "DeleteContent" }, { type: "Notify" }, { type: "AskJev", signal: pick(["x", "y"]) }, { type: "AskJev", signal: "x" }])),
		...(chance(0.1) ? [{ type: pick(["Close", "Escalate"]) }] : []), ...(chance(0.1) ? [{ type: "Route", flow: "two" }] : [])
	];
	const evaluations = Array.from({ length: count * 3 }, () => {
		const made: any = chance(0.3) ? pick(passing) : mend({
			id: "one", name: "One", listens: { sources: ["Content"] }, strong_weight: pick([40, 60, 100]), min_kinds: pick([1, 2, 3]), band_width: pick([10, 50]),
			on_signal: chance(0.3) ? [{ type: "If", condition: pick(["signal.confidence < 0.5", "member.joined_hours < 5", "signal.category_id == \"\""]), then: [pick([{ type: "Ignore" }, { type: "Route", flow: "two" }])] }] : [],
			on_review: { confirmed: [{ type: "If", condition: "case.score > 100", then: [{ type: "Notify" }], else: [{ type: "Log" }] }], false_positive: [{ type: "Log" }] },
			levels: [100, 150, 220].slice(0, pick([0, 1, 2, 3, 3])).map(min_score => ({ min_score, review: pick(["automatic", "automatic", "manual"]), steps: levelSteps() })),
			safety: { min_action_confidence: pick([0, 0.5, 0.9]), act_on_fallback: chance(0.5) }, overflow: pick(["refuse", "expire_oldest", "close_automatically"])
		});
		const signal = () => ({
			id: Math.floor(random() * 1_000), kind: pick(["a.b", "a.c", "a.d", "a.b", "a.c", chance(0.2) ? "repaint.report.moderator_flag" : "a.d"]), source: pick(["Content", "Risk", "Plugin"]),
			confidence: pick([0, 0.3, 0.5, 0.95, 1]), fallback: chance(0.2), isAnswer: chance(0.2), weight: pick([0, 25, 40, 60, 100, 100]), expiresAt: NOW + pick([-5, 0, 1, 60_000, 90_000]),
			context: chance(0.1) ? null : {
				memberId: pick([null, "123456789012345678", "1381870000000000000", "12"]), channelId: pick([null, "5"]), observedAt: NOW - pick([0, 0, 1_000, 7_200_000]),
				facts: pick([null, {}, { categoryId: null }, { categoryId: "9", member: { isMember: pick([true, null]), joinedAt: pick([null, NOW - 9_000_000, NOW + 5]), roleIds: pick([null, ["1"]]), activeInfractions: pick([null, 2]) } }])
			}
		});
		const openCase = chance(0.5) ? null : {
			peakScore: pick([0, 100, 400]), alertedBand: pick([0, 1, 2, 5]), levelScore: pick([0, 0, 100, 150]), heldLevel: pick([null, 100, 150]), waitsForReview: chance(0.15),
			isEscalated: chance(0.3), asked: pick([[], ["x"]]), signals: some(3, signal)
		};
		const arrived = some(4, signal);
		const queue = { openCount: pick([0, 5, 6]), limit: 5, hasOpenCaseOfFlow: chance(0.5) };
		const flags = { mustWait: chance(0.1), mustOpen: chance(0.1) };
		const dated = (found: any) => ({ ...found, expiresAt: new Date(found.expiresAt), context: found.context ? { ...found.context, observedAt: new Date(found.context.observedAt) } : undefined });
		const parsed = config.DetectionFlowSchema.parse(made);
		const now = new Date(NOW);
		const signals = arrived.map(dated);
		const sorted = outside(() => config.sortArrivals(parsed, signals));
		const at = (found: any) => signals.indexOf(found);
		const plan = ({ type, params, position, status, signalIds }: any) => ({ step: { type, ...params }, position, isProposed: status === "Proposed", signalIds });
		const result = outside(() => config.evaluateSignals({ flow: parsed, openCase: openCase && { ...openCase, signals: openCase.signals.map(dated) }, candidates: signals, queue, now, ...flags }));
		const { type, attach, status, decision, nextExpiryAt, ...rest } = result;
		return {
			flow: made, openCase, arrived, queue, ...flags,
			sorted: { counted: sorted.counted.map(at), ignored: sorted.ignored.map(at), routed: sorted.routed.map(({ candidate, flow }: any) => [at(candidate), flow]), isUnread: sorted.isUnread },
			result: type !== "change" ? { type, score: result.score } : {
				...rest, nextExpiry: nextExpiryAt && nextExpiryAt.getTime(),
				decision: decision && {
					levelScore: decision.levelScore, mode: decision.mode, replacesProposals: decision.replacesProposals, approved: decision.approvesProposals ? decision.approvedSignalIds : null,
					actions: decision.actions.map(plan), isUnread: decision.isUnread ?? false, isEscalating: decision.isEscalating ?? false, isClosing: decision.isClosing ?? false, route: decision.route ?? null
				}
			},
			// Stored signals always have a context, which is what verdicts are about.
			verdicts: ["confirmed", "false_positive"].map(verdict => outside(() => config.verdictActions({ flow: parsed, verdict, score: 120, signals: signals.filter((found: any) => found.context), now })).map(plan))
		};
	});

	const builtIn = config.createSignalKindRegistry([...config.BUILT_IN_CONTENT_KINDS, ...config.BUILT_IN_REPORT_KINDS, ...config.BUILT_IN_RISK_KINDS]);
	const known = [{}, detection, { ...detection, signals: { "repaint.risk.young_account": {}, "repaint.report.message": { enabled: false } }, risk_analysis: {} }].flatMap(settings => {
		const parsed = config.DetectionConfigSchema.parse(settings);
		const names = ["repaint.content.custom.drama", "repaint.content.custom.names", "repaint.content.custom.none", "guard.raid", "guard.spam", "own.app.raid", "none.such", ...[...config.BUILT_IN_CONTENT_KINDS, ...config.BUILT_IN_REPORT_KINDS, ...config.BUILT_IN_RISK_KINDS].map(({ kind }: any) => kind)];
		return [0, 1].map(tier => ({
			settings, tier,
			kinds: names.map(name => {
				const found = config.serverSignalKinds(builtIn, parsed, config.TIER_LIMITS.custom_signals.values[tier], config.TIER_LIMITS.plugin_apps.values[tier]).get(name);
				if (!found) return [name, null];
				const { kind, source, appId, label, subjects } = found;
				return [name, { kind, source, appId: appId ?? null, label, subjects, ...config.resolveSignalKind(found, parsed.signals[name]) }];
			})
		}));
	});

	return {
		cases, routed, switches, evaluations, known,
		kinds: [...config.BUILT_IN_CONTENT_KINDS, ...config.BUILT_IN_REPORT_KINDS, ...config.BUILT_IN_RISK_KINDS].map(({ kind, source, label, subjects, weight, expiresAfterMs }: any) => ({ kind, source, label, subjects, weight, expiresAfterMs })),
		variables: [config.SIGNAL_VARIABLE_DEFINITIONS, config.MEMBER_VARIABLE_DEFINITIONS, config.CASE_VARIABLE_DEFINITIONS, config.SCAN_VARIABLE_DEFINITIONS]
	};
}
