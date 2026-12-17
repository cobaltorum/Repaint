import type { DashboardBotError } from "@repaint/dashboard-contracts";

/**
 * What an error was about, for filtering the log.
 */
export type ErrorKind = "logs" | "automod" | "reviews" | "responses" | "other";

/**
 * The kinds in the order the filter lists them, with their names.
 */
export const ERROR_KINDS: readonly (readonly [ErrorKind, string])[] = [
	["logs", "Logs"],
	["automod", "Auto Moderation"],
	["reviews", "Reports and reviews"],
	["responses", "Responses"],
	["other", "Other"]
];

/**
 * The same error, wherever and whenever it happened: the bot keeps one entry per channel and day,
 * and the log shows them as one row.
 */
export interface ErrorGroup {
	readonly key: string;
	readonly kind: ErrorKind;
	/** The newest entry, whose explanation the row shows. */
	readonly latest: DashboardBotError;
	/** Every entry, newest first. */
	readonly entries: readonly DashboardBotError[];
	readonly occurrences: number;
	/** The channels it happened in, most recent first. */
	readonly channelIds: readonly string[];
}

/**
 * The messages that went wrong, named for a failed log instead of the task the bot was doing.
 */
const LOG_LABELS: Readonly<Record<string, string>> = {
	"logging.warn_done": "Warning log",
	"logging.mute_done": "Mute log",
	"logging.kick_done": "Kick log",
	"logging.ban_done": "Ban log",
	"logging.unmute_done": "Unmute log",
	"logging.unban_done": "Unban log",
	"logging.quick_mute_done": "Quick mute log",
	"logging.quick_purge_done": "Quick purge log",
	"logging.report_reviewed": "Message report log",
	"logging.ban_request_reviewed": "Ban request log",
	"logging.delete_infraction": "Infraction deletion log",
	"logging.update_infraction_reason": "Infraction reason update log",
	"logging.update_infraction_expiration": "Infraction expiration update log"
};

/**
 * Works out what an error was about from what the bot was doing.
 */
export function errorKind(error: DashboardBotError): ErrorKind {
	const operation = error.operation.toLowerCase();

	if (
		error.ruleId ||
		/automod|auto moderation|filter|flagged|peak|avatar|linked/.test(operation)
	)
		return "automod";
	if (error.responseKey?.startsWith("logging.") || /\blog\b/.test(operation)) return "logs";
	if (/report|ban request|review/.test(operation)) return "reviews";
	if (error.responseKey) return "responses";

	return "other";
}

/**
 * What the bot was doing, such as "Ban log", without the trailing full stop.
 */
export function errorTask(error: DashboardBotError): string {
	return LOG_LABELS[error.responseKey ?? ""] ?? error.operation.replace(/\.$/, "");
}

/**
 * Groups the same error across channels and days, newest first.
 */
export function groupErrors(entries: readonly DashboardBotError[]): ErrorGroup[] {
	const groups = new Map<string, DashboardBotError[]>();

	for (const entry of entries) {
		const key = [
			entry.title,
			entry.code,
			entry.operation,
			entry.responseKey,
			entry.ruleId
		].join("\u0000");

		groups.set(key, [...(groups.get(key) ?? []), entry]);
	}

	return [...groups]
		.map(([key, group]) => {
			const sorted = [...group].sort((left, right) =>
				right.lastSeenAt.localeCompare(left.lastSeenAt)
			);

			return {
				key,
				kind: errorKind(sorted[0]!),
				latest: sorted[0]!,
				entries: sorted,
				occurrences: sorted.reduce((total, entry) => total + entry.occurrences, 0),
				channelIds: [
					...new Set(
						sorted.flatMap(entry => (entry.channelId ? [entry.channelId] : []))
					)
				]
			};
		})
		.sort((left, right) => right.latest.lastSeenAt.localeCompare(left.latest.lastSeenAt));
}

/**
 * Where to fix an error: the setting behind it, as a page address and a button label.
 */
export function fixTarget(
	group: ErrorGroup
): { readonly page: string; readonly label: string } | null {
	const { responseKey } = group.latest;

	if (responseKey && !responseKey.startsWith("logging."))
		return { page: `responses/${responseKey}`, label: "Edit this message" };

	switch (group.kind) {
		case "automod":
			return { page: "automod", label: "Open Auto Moderation" };
		case "logs":
			return { page: "logging", label: "Open Logging" };
		case "reviews":
			return { page: "moderation", label: "Open Moderation" };
		default:
			return responseKey
				? { page: `responses/${responseKey}`, label: "Edit this message" }
				: null;
	}
}

/**
 * Whether a group matches a search: every word appears in its title, explanation, task, or the
 * names of its channels.
 */
export function matchesSearch(
	group: ErrorGroup,
	search: string,
	channelName: (id: string) => string
): boolean {
	const words = search.toLowerCase().split(/\s+/).filter(Boolean);
	const text = [
		group.latest.title,
		group.latest.description,
		errorTask(group.latest),
		group.latest.code,
		...group.channelIds.map(channelName)
	]
		.join(" ")
		.toLowerCase();

	return words.every(word => text.includes(word));
}

const RELATIVE = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "short" });

/**
 * How long ago something was, such as "3 hr. ago".
 */
export function timeAgo(iso: string): string {
	const seconds = (new Date(iso).getTime() - Date.now()) / 1000;
	const steps: readonly (readonly [Intl.RelativeTimeFormatUnit, number])[] = [
		["second", 60],
		["minute", 60],
		["hour", 24],
		["day", 7],
		["week", 5],
		["month", 12]
	];
	let value = seconds;

	for (const [unit, size] of steps) {
		if (Math.abs(value) < size) return RELATIVE.format(Math.round(value), unit);
		value /= size;
	}

	return RELATIVE.format(Math.round(value), "year");
}
