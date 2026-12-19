import { z } from "zod";

import type { ResponseVariableDefinitions } from "@repaint/responses";

import type { WeightedSignal } from "./Scoring.js";

/**
 * What Repaint knew about a member as a signal was submitted.
 */
export interface MemberFacts {
	/** Whether they were in the server, or null where that wasn't read. */
	readonly isMember: boolean | null;

	/** When they joined, in milliseconds since 1970, or null where that isn't known. */
	readonly joinedAt: number | null;

	/** Their roles, or null where they weren't read. */
	readonly roleIds: readonly string[] | null;

	/** Their infractions that hadn't expired, or null where they weren't counted. */
	readonly activeInfractions: number | null;
}

/**
 * What's gathered about a signal before it's judged. What's left out is unknown.
 */
export interface SignalFacts {
	/** What was known about its member. */
	readonly member?: MemberFacts;

	/** The category above the signal's channel, or null where there's none. */
	readonly categoryId?: string | null;
}

/**
 * Signal facts as they're stored, checked as they're read back.
 */
const SignalFactsSchema: z.ZodType<SignalFacts> = z.object({
	member: z
		.object({
			isMember: z.boolean().nullable(),
			joinedAt: z.number().nullable(),
			roleIds: z.array(z.string()).nullable(),
			activeInfractions: z.number().nullable()
		})
		.optional(),
	categoryId: z.string().nullable().optional()
});

/**
 * Reads stored signal facts.
 *
 * @param value The stored value.
 * @returns The facts, or null where there are none or they can't be read, which leaves them
 * unknown.
 */
export function readSignalFacts(value: unknown): SignalFacts | null {
	const parsed = SignalFactsSchema.safeParse(value);

	return parsed.success ? parsed.data : null;
}

/**
 * What conditions can read about one signal.
 */
export interface SignalContext {
	/** The member the signal is about or belongs to. */
	readonly memberId: string | null;

	/** The channel it's about. */
	readonly channelId: string | null;

	/** When it was observed. */
	readonly observedAt: Date;

	/** What was gathered about it. */
	readonly facts: SignalFacts | null;
}

/**
 * The first moment Discord's IDs count from.
 */
const DISCORD_EPOCH = 1_420_070_400_000;

/**
 * An hour, in milliseconds.
 */
const HOUR_MS = 3_600_000;

/**
 * What steps can read about the signal that arrived.
 */
export const SIGNAL_VARIABLE_DEFINITIONS = {
	"signal.kind": text("The signal's kind.", "repaint.content.filter_bypass"),
	"signal.source": text("Where it came from: Content, Risk, Plugin, or Report.", "Content"),
	"signal.confidence": number("How sure its source was, from 0 to 1.", 0.8),
	"signal.fallback": flag("Whether a fallback model produced it."),
	"signal.channel_id": text("Its channel's ID, or empty.", "123456789012345678"),
	"signal.category_id": text("The ID of the category above its channel, or empty.", "")
} as const satisfies ResponseVariableDefinitions;

/**
 * What steps can read about the member the signal is about.
 */
export const MEMBER_VARIABLE_DEFINITIONS = {
	"member.account_age_hours": number("How old their account was, in hours.", 72),
	"member.is_member": flag("Whether they were in the server."),
	"member.joined_hours": number("How long they had been in the server, in hours.", 12),
	"member.roles": texts("The IDs of the roles they held.", "123456789012345678"),
	"member.active_infractions": number("Their infractions that hadn't expired.", 1)
} as const satisfies ResponseVariableDefinitions;

/**
 * What a scan condition can read: the author and the channel, before anything is sent.
 */
export const SCAN_VARIABLE_DEFINITIONS = {
	...MEMBER_VARIABLE_DEFINITIONS,
	"channel.id": text("The message's channel ID.", "123456789012345678"),
	"channel.category_id": text("The ID of the category above it, or empty.", "")
} as const satisfies ResponseVariableDefinitions;

/**
 * Reads what's known about a member. A value that isn't known is left out.
 *
 * @param memberId The member, if the signal has one.
 * @param facts What was gathered about them.
 * @param at The moment to measure ages at.
 * @returns The values by variable name.
 */
export function memberValues(
	memberId: string | null,
	facts: MemberFacts | undefined,
	at: Date
): Record<string, unknown> {
	if (!memberId || !/^\d{17,20}$/.test(memberId)) return {};

	const values: Record<string, unknown> = {
		"member.account_age_hours": hoursBetween(
			Number(BigInt(memberId) >> 22n) + DISCORD_EPOCH,
			at.getTime()
		)
	};

	if (!facts) return values;

	if (facts.isMember !== null) values["member.is_member"] = facts.isMember;
	if (facts.joinedAt !== null)
		values["member.joined_hours"] = hoursBetween(facts.joinedAt, at.getTime());
	if (facts.roleIds) values["member.roles"] = [...facts.roleIds];
	if (facts.activeInfractions !== null)
		values["member.active_infractions"] = facts.activeInfractions;

	return values;
}

/**
 * Reads what's known about a signal and its member, as they were when it was observed.
 *
 * @param signal The signal.
 * @returns The values by variable name. A value that isn't known is left out.
 */
export function signalValues(signal: WeightedSignal): Record<string, unknown> {
	const { context } = signal;
	const values: Record<string, unknown> = {
		"signal.kind": signal.kind,
		"signal.source": signal.source,
		"signal.confidence": signal.confidence,
		"signal.fallback": signal.fallback
	};

	if (!context) return values;

	values["signal.channel_id"] = context.channelId ?? "";

	if (!context.channelId) values["signal.category_id"] = "";
	else if (context.facts?.categoryId !== undefined)
		values["signal.category_id"] = context.facts.categoryId ?? "";

	return {
		...values,
		...memberValues(context.memberId, context.facts?.member, context.observedAt)
	};
}

/**
 * What a level's steps can read about the case. Never anything a member wrote: detection matches
 * no text itself, and nothing built from a condition can quote them.
 */
export const CASE_VARIABLE_DEFINITIONS = {
	"case.score": { type: "number", description: "The case's score now.", example: 140 },
	"case.signals": { type: "number", description: "How many signals count.", example: 2 },
	"case.kinds": {
		type: "collection",
		description: "The kinds of signal that count.",
		items: {
			value: {
				type: "string",
				description: "A signal kind.",
				example: "repaint.content.filter_bypass"
			}
		},
		example: [{ value: "repaint.content.filter_bypass" }]
	},
	"case.is_new": {
		type: "boolean",
		description: "Whether the case is opening now.",
		example: true
	}
} as const satisfies ResponseVariableDefinitions;

/**
 * Reads a case's values.
 *
 * @param data The case's score, its signals, whether it's opening, and the time.
 * @returns The values by variable name.
 */
export function caseValues(data: {
	readonly score: number;
	readonly signals: readonly WeightedSignal[];
	readonly isNew: boolean;
	readonly now: Date;
}): Record<string, unknown> {
	const counting = data.signals.filter(
		signal => signal.weight > 0 && signal.expiresAt > data.now
	);

	return {
		"case.score": data.score,
		"case.signals": counting.length,
		"case.kinds": [...new Set(counting.map(signal => signal.kind))],
		"case.is_new": data.isNew
	};
}

/**
 * Describes a text value.
 *
 * @param description What it is.
 * @param example An example.
 * @returns The definition.
 */
function text(description: string, example: string) {
	return { type: "string", description, example } as const;
}

/**
 * Describes a number.
 *
 * @param description What it is.
 * @param example An example.
 * @returns The definition.
 */
function number(description: string, example: number) {
	return { type: "number", description, example } as const;
}

/**
 * Describes a yes or no.
 *
 * @param description What it is.
 * @returns The definition.
 */
function flag(description: string) {
	return { type: "boolean", description, example: true } as const;
}

/**
 * Describes a list of text values.
 *
 * @param description What it is.
 * @param example An example item.
 * @returns The definition.
 */
function texts(description: string, example: string) {
	return {
		type: "collection",
		description,
		items: { value: text(description, example) },
		example: [{ value: example }]
	} as const;
}

/**
 * Measures the hours between two times, never less than none.
 *
 * @param from The earlier time, in milliseconds.
 * @param to The later time, in milliseconds.
 * @returns The hours.
 */
function hoursBetween(from: number, to: number): number {
	return Math.max(0, (to - from) / HOUR_MS);
}
