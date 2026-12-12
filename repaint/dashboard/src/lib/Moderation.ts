import type { LockPermission } from "@repaint/config";

/**
 * The units duration text can use, as the bot reads them, in milliseconds.
 */
const DURATION_UNITS: Readonly<Record<string, number>> = {
	ms: 1,
	s: 1_000,
	sec: 1_000,
	secs: 1_000,
	second: 1_000,
	seconds: 1_000,
	m: 60_000,
	min: 60_000,
	mins: 60_000,
	minute: 60_000,
	minutes: 60_000,
	h: 3_600_000,
	hr: 3_600_000,
	hrs: 3_600_000,
	hour: 3_600_000,
	hours: 3_600_000,
	d: 86_400_000,
	day: 86_400_000,
	days: 86_400_000,
	w: 604_800_000,
	week: 604_800_000,
	weeks: 604_800_000,
	y: 31_557_600_000,
	yr: 31_557_600_000,
	yrs: 31_557_600_000,
	year: 31_557_600_000,
	years: 31_557_600_000
};

/**
 * Reads duration text such as "3d" or "1 hour" as milliseconds. A bare number is seconds.
 *
 * @returns The duration, or null when it isn't one.
 */
export function durationToMs(text: string): number | null {
	const match = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/i.exec(text.trim());

	if (!match) return null;

	const size = match[2] ? DURATION_UNITS[match[2].toLowerCase()] : 1_000;

	return size === undefined ? null : Math.round(Number(match[1]) * size);
}

/**
 * Writes milliseconds as duration text in their largest whole unit, such as "3d".
 */
export function msToDuration(delay: number): string {
	for (const [unit, size] of [
		["d", 86_400_000],
		["h", 3_600_000],
		["m", 60_000]
	] as const)
		if (delay % size === 0) return `${delay / size}${unit}`;

	return `${Math.round(delay / 1_000)}s`;
}

/**
 * The permissions a lock can take away, grouped and named as Discord names them.
 */
export const LOCK_PERMISSION_GROUPS: readonly {
	readonly label: string;
	readonly permissions: readonly (readonly [LockPermission, string])[];
}[] = [
	{
		label: "Messages",
		permissions: [
			["SendMessages", "Send messages"],
			["AddReactions", "Add reactions"],
			["AttachFiles", "Attach files"],
			["EmbedLinks", "Embed links"],
			["UseExternalEmojis", "Use external emojis"],
			["UseExternalStickers", "Use external stickers"],
			["SendVoiceMessages", "Send voice messages"],
			["SendPolls", "Create polls"],
			["UseApplicationCommands", "Use app commands"]
		]
	},
	{
		label: "Threads",
		permissions: [
			["SendMessagesInThreads", "Send messages in threads"],
			["CreatePublicThreads", "Create public threads"],
			["CreatePrivateThreads", "Create private threads"]
		]
	},
	{
		label: "Voice",
		permissions: [
			["Connect", "Connect"],
			["Speak", "Speak"],
			["Stream", "Video"]
		]
	},
	{
		label: "Access",
		permissions: [["ViewChannel", "View channel"]]
	}
];

/**
 * Who can delete a reported message, in the order the report settings list them.
 */
export const REPORT_DELETERS = [
	["author", "Its author"],
	["moderator", "A moderator"],
	["reviewer", "A report reviewer"],
	["repaint", "Repaint"],
	["bot", "Another bot"],
	["ban", "A ban's message cleanup"]
] as const;

/**
 * What happens to a report when its message is deleted.
 */
export const REPORT_OUTCOMES = [
	["none", "Leave it open"],
	["resolve", "Mark resolved"],
	["disregard", "Disregard it"]
] as const;

/**
 * Every infraction action, with what a moderator does and what the member gets.
 */
export const INFRACTION_ACTIONS = [
	["Warn", "Warn", "warning"],
	["Mute", "Mute", "mute"],
	["Kick", "Kick", "kick"],
	["Ban", "Ban", "ban"],
	["Unmute", "Unmute", "unmute"],
	["Unban", "Unban", "unban"]
] as const;

export type InfractionActionName = (typeof INFRACTION_ACTIONS)[number][0];

/** The actions an escalation rule counts and gives. */
export const PUNISHMENTS = ["Warn", "Mute", "Kick", "Ban"] as const;

/**
 * An escalation rule as a sentence, such as "3 warnings within 7d: mute for 1h".
 */
export function describeThreshold(threshold: {
	readonly action: string;
	readonly type: string;
	readonly count: number;
	readonly time_window?: number;
	readonly punishment_action: string;
	readonly punishment_duration?: string | null;
}): string {
	const noun =
		INFRACTION_ACTIONS.find(([name]) => name === threshold.action)?.[2] ?? "infraction";
	const counted = `${threshold.count} ${threshold.type === "Automatic" ? "automatic " : ""}${noun}${threshold.count === 1 ? "" : "s"}`;
	const within = threshold.time_window ? ` within ${msToDuration(threshold.time_window)}` : "";
	const duration =
		threshold.punishment_action === "Kick"
			? ""
			: !threshold.punishment_duration ||
				  durationToMs(threshold.punishment_duration) === null
				? threshold.punishment_action === "Warn"
					? ""
					: " permanently"
				: ` for ${msToDuration(durationToMs(threshold.punishment_duration)!)}`;

	return `${counted}${within}: ${threshold.punishment_action.toLowerCase()}${duration}`;
}

/**
 * The message ID in a pasted ID or message link, or null.
 */
export function readMessageId(text: string): string | null {
	const trimmed = text.trim();

	return (
		/^(\d{17,20})$/.exec(trimmed)?.[1] ??
		/discord(?:app)?\.com\/channels\/(?:\d+|@me)\/\d{17,20}\/(\d{17,20})\/?$/.exec(
			trimmed
		)?.[1] ??
		null
	);
}

/**
 * The badge for a review queue, such as "3 open" or "23 of 25 open", or null when it's empty.
 * The plan limit only shows once the queue is 80% full.
 */
export function describeQueue(count: number, limit: number, label: string): string | null {
	if (count <= 0) return null;

	return count >= limit * 0.8 ? `${count} of ${limit} ${label}` : `${count} ${label}`;
}
