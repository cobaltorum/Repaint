import { DetectionSubjectType, SignalSource } from "@repaint/database";
import { z } from "zod";

import type { SignalKindDefinition } from "./Kinds.js";
import type { RiskCheck } from "./RiskSettings.js";

/**
 * What every Risk Analysis kind starts with.
 */
export const RISK_KIND_PREFIX = "repaint.risk.";

/**
 * An hour, in milliseconds.
 */
const HOUR_MS = 3_600_000;

/**
 * A count in a check's evidence.
 */
const COUNT = z.number().int().min(0).max(1_000_000);

/**
 * A Risk Analysis kind, with the check it belongs to.
 */
export type RiskKindDefinition = SignalKindDefinition & { readonly check: RiskCheck };

const { Member, Message, Channel, Server } = DetectionSubjectType;

/**
 * Every Risk Analysis kind, in the order the settings list them. Their evidence is numbers and
 * IDs: it holds nothing a member wrote or is called.
 */
export const BUILT_IN_RISK_KINDS: readonly RiskKindDefinition[] = [
	riskKindOf("young_account", {
		label: "Young account",
		subject: Member,
		weight: 25,
		hours: 24,
		evidence: z.object({ age_days: COUNT })
	}),
	riskKindOf("banned_name", {
		label: "Name like a banned member",
		subject: Member,
		weight: 40,
		hours: 24,
		evidence: z.object({
			alike_percent: COUNT.optional(),
			/** Whether Discord gives both the same avatar. */
			same_avatar: z.boolean().optional(),
			avatar_alike_percent: COUNT.optional()
		})
	}),
	riskKindOf("quick_return", {
		label: "Back soon after a kick or ban",
		subject: Member,
		weight: 30,
		hours: 24,
		evidence: z.object({ after: z.enum(["kick", "unban"]), days: COUNT })
	}),
	riskKindOf("linked_banned", {
		label: "Linked to a banned account",
		subject: Member,
		weight: 80,
		hours: 168,
		evidence: z.object({})
	}),
	riskKindOf("join_wave", {
		label: "Join wave",
		subject: Server,
		weight: 60,
		hours: 1,
		evidence: z.object({ joins: COUNT, seconds: COUNT })
	}),
	riskKindOf("copy_paste", {
		label: "Copied messages from new members",
		subject: Member,
		weight: 60,
		hours: 24,
		evidence: z.object({ members: COUNT })
	}),
	riskKindOf("mass_mention", {
		label: "Mass mention",
		subject: Message,
		weight: 40,
		hours: 24,
		evidence: z.object({ mentions: COUNT })
	}),
	riskKindOf("channel_spike", {
		label: "Channel spike",
		subject: Channel,
		weight: 40,
		hours: 1,
		evidence: z.object({ messages: COUNT, usual: COUNT })
	}),
	riskKindOf("flag_surge", {
		label: "Flag surge",
		subject: Channel,
		weight: 60,
		hours: 1,
		evidence: z.object({ signals: COUNT, minutes: COUNT })
	}),
	riskKindOf("hostile_channel", {
		label: "Channel turning hostile",
		subject: Channel,
		weight: 40,
		hours: 1,
		evidence: z.object({ mean_percent: COUNT, messages: COUNT })
	}),
	riskKindOf("name_rule", {
		label: "Name filter match",
		subject: Member,
		weight: 40,
		hours: 24,
		evidence: z.object({ rule: z.string().max(100).optional() })
	}),
	riskKindOf("join_screen", {
		label: "Join protection catch",
		subject: Member,
		weight: 25,
		hours: 24,
		evidence: z.object({ why: z.enum(["screening", "raid"]) })
	})
];

/**
 * Finds a Risk Analysis kind's check.
 *
 * @param kind The namespaced kind.
 * @returns The check, or null for any other kind.
 */
export function riskCheckOf(kind: string): RiskCheck | null {
	if (!kind.startsWith(RISK_KIND_PREFIX)) return null;

	return BUILT_IN_RISK_KINDS.find(definition => definition.kind === kind)?.check ?? null;
}

/**
 * Gives a check's kind.
 *
 * @param check The check.
 * @returns Its namespaced kind.
 */
export function riskKind(check: RiskCheck): string {
	return RISK_KIND_PREFIX + check;
}

/**
 * Makes the retry key that keeps a check from telling of one subject again within its cooldown,
 * however many workers saw it and whether the bot restarted in between.
 *
 * @param check The check.
 * @param subjectId What the signal is about.
 * @param now When it was seen.
 * @param cooldownMinutes The server's cooldown.
 * @returns The key.
 */
export function riskKey(
	check: RiskCheck,
	subjectId: string,
	now: Date,
	cooldownMinutes: number
): string {
	return `risk:${check}:${subjectId}:${Math.floor(now.getTime() / (cooldownMinutes * 60_000))}`;
}

/**
 * Defines one check's kind.
 *
 * @param check The check.
 * @param definition What it's called, what it's about, what it weighs, how many hours it counts,
 * and what its evidence holds.
 * @returns The kind.
 */
function riskKindOf(
	check: RiskCheck,
	definition: {
		readonly label: string;
		readonly subject: DetectionSubjectType;
		readonly weight: number;
		readonly hours: number;
		readonly evidence: z.ZodType<Record<string, unknown>>;
	}
): RiskKindDefinition {
	return {
		check,
		kind: RISK_KIND_PREFIX + check,
		source: SignalSource.Risk,
		label: definition.label,
		subjects: [definition.subject],
		weight: definition.weight,
		minConfidence: 0,
		expiresAfterMs: definition.hours * HOUR_MS,
		evidence: definition.evidence,
		content: null
	};
}
