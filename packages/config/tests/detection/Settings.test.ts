import { describe, expect, test } from "vitest";

import {
	AccountContentSchema,
	DetectionConfigSchema,
	DetectionFlowSchema,
	admitSignal,
	retentionCutoffs,
	RiskSettingsSchema
} from "../../src/detection/index.js";
import { NOW, flow } from "./Fixtures.js";

const base = { id: "a", name: "A", listens: { sources: ["Content"] } };
const accepts = (value: unknown) => DetectionFlowSchema.safeParse(value).success;
const level = (action: Record<string, unknown>) => ({
	...base,
	levels: [{ min_score: 100, steps: [action] }]
});

describe("flow settings", () => {
	test("uses SCUtilities' numbers and safe defaults", () => {
		expect(flow()).toMatchObject({
			threshold: 100,
			strong_weight: 60,
			band_width: 50,
			case_subject: "member",
			overflow: "refuse",
			safety: { min_action_confidence: 0.5, act_on_fallback: false },
			levels: []
		});
	});

	test("starts off, with no flows", () => {
		expect(DetectionConfigSchema.parse({})).toEqual({
			enabled: false,
			reviewer_roles: [],
			punishment_cooldown_ms: 60_000,
			statistics_days: 365,
			plugins: { quiet_after_minutes: 15, apps: [] },
			alerts: { webhook: null, mention_roles: [], mention_again: "never" },
			alt_patterns: [],
			content_analysis: {
				enabled: false,
				reuse_results: false,
				image_backup: false,
				gate_sensitivity: "medium",
				priority_threshold: 2,
				priority_half_life_days: 7,
				skipped_storage_percent: 25,
				sampling: false,
				rescan_edits: false,
				rescan_hot_channels: false,
				rescans_per_member: 20,
				include_channels: [],
				exclude_channels: [],
				immune_roles: [],
				context: {
					recent_messages: 10,
					reply_chain: 3,
					earlier_flagged: 5,
					characters: 500
				},
				filter_bypass: {
					enabled: false,
					cutoff: 2,
					use_automod_rules: false,
					word_dictionaries: [],
					pattern_dictionaries: [],
					ask_when: ""
				},
				media_when: "",
				custom_signals: []
			},
			report_signals: false,
			risk_analysis: RiskSettingsSchema.parse({}),
			account_content: AccountContentSchema.parse({}),
			live: { hot_signals_5m: 2, hot_signals_15m: 5 },
			signals: {},
			flows: []
		});
	});

	test("parses its own output unchanged, as the dashboard saves it", () => {
		const parsed = DetectionConfigSchema.parse({
			signals: { "test.content.weak": { expires_after: "2h" } },
			flows: [level({ type: "Infraction", action: "Mute", duration: "1h" })]
		});

		expect(DetectionConfigSchema.parse(parsed)).toEqual(parsed);
	});

	test("needs something to listen to", () => {
		expect(accepts({ id: "a", name: "A" })).toBe(false);
	});

	test("lists levels in order, from the threshold up", () => {
		expect(accepts({ ...base, levels: [{ min_score: 99 }] })).toBe(false);
		expect(accepts({ ...base, levels: [{ min_score: 150 }, { min_score: 150 }] })).toBe(
			false
		);
		expect(accepts({ ...base, levels: [{ min_score: 100 }, { min_score: 150 }] })).toBe(true);
	});

	test("checks punishment durations", () => {
		expect(accepts(level({ type: "Infraction", action: "Mute" }))).toBe(false);
		expect(accepts(level({ type: "Infraction", action: "Mute", duration: "29d" }))).toBe(
			false
		);
		expect(accepts(level({ type: "Infraction", action: "Kick", duration: "1h" }))).toBe(
			false
		);
		expect(accepts(level({ type: "Infraction", action: "Ban" }))).toBe(true);
	});

	test("does not accept routing before step flows exist", () => {
		expect(accepts(level({ type: "Route" }))).toBe(false);
	});

	test("gives every flow its own ID", () => {
		expect(DetectionConfigSchema.safeParse({ flows: [base, base] }).success).toBe(false);
	});
});

describe("retention", () => {
	const daysBefore = (days: number) => new Date(NOW.getTime() - days * 86_400_000);

	test("caps content at 14 days even when signals are kept longer", () => {
		expect(retentionCutoffs(NOW, 30)).toEqual({
			records: daysBefore(30),
			content: daysBefore(14)
		});
	});

	test("never keeps content longer than its signal", () => {
		expect(retentionCutoffs(NOW, 7).content).toEqual(daysBefore(7));
	});
});

describe("storage admission", () => {
	const admit = (usedBytes: number, contentBytes = 40) =>
		admitSignal({ usedBytes, quotaBytes: 1_000, bytes: 50, contentBytes });

	test("keeps content up to 90% of the quota", () => {
		expect(admit(850)).toBe("full");
		expect(admit(851)).toBe("without_content");
	});

	test("refuses a signal past the quota", () => {
		expect(admit(990)).toBe("without_content");
		expect(admit(991)).toBe("refused");
	});

	test("has no content to drop from a signal without any", () => {
		expect(admit(950, 0)).toBe("full");
		expect(admit(951, 0)).toBe("refused");
	});
});
