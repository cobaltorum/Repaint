import type { RawGuildConfig } from "@repaint/config";
import type { DashboardBotError } from "@repaint/dashboard-contracts";

export type LogCategory = keyof RawGuildConfig["logging"];

/** The exclusion lists a category can have. */
export type IgnoreList = "ignored_channels" | "ignored_users" | "ignored_roles";

/**
 * One logging category as the page shows it.
 */
export interface LogCategoryInfo {
	readonly key: LogCategory;
	readonly title: string;
	readonly description: string;
	/** Its events and what they're called, when it lets you choose. */
	readonly events: readonly (readonly [string, string])[];
	readonly ignores: readonly IgnoreList[];
	/** The log messages it sends, as response keys and names. */
	readonly messages: readonly (readonly [string, string])[];
	/** Its on-or-off settings, when it has any. */
	readonly switches?: readonly LogSwitch[];
}

/**
 * An on-or-off setting of one category.
 */
export interface LogSwitch {
	readonly key: "always_send" | "ignore_bots";
	readonly title: string;
	readonly description: string;
	/** What the card says while closed, when it's on and when it's off; empty says nothing. */
	readonly on: string;
	readonly off: string;
}

const CHANGES = [
	["Create", "Created"],
	["Update", "Changed"],
	["Delete", "Deleted"]
] as const;

/**
 * The categories in the page's sections and order.
 */
export const LOG_SECTIONS: readonly {
	readonly label: string;
	readonly categories: readonly LogCategoryInfo[];
}[] = [
	{
		label: "Moderation",
		categories: [
			{
				key: "infractions",
				title: "Infractions",
				description: "Warnings, mutes, kicks and bans, and changes to them.",
				events: [],
				ignores: ["ignored_users", "ignored_roles"],
				messages: [
					["logging.warn_done", "Warning"],
					["logging.mute_done", "Mute"],
					["logging.unmute_done", "Unmute"],
					["logging.kick_done", "Kick"],
					["logging.ban_done", "Ban"],
					["logging.unban_done", "Unban"],
					["logging.update_infraction_reason", "Reason changed"],
					["logging.update_infraction_expiration", "Expiry changed"],
					["logging.delete_infraction", "Infraction deleted"],
					["logging.clear_infractions", "Infractions cleared"]
				]
			},
			{
				key: "evidence",
				title: "Evidence",
				description:
					"Evidence added to or deleted from infractions. Without a channel here, evidence is only logged in the infractions channel, when an infraction's log can't be edited to show it.",
				events: [],
				ignores: [],
				switches: [
					{
						key: "always_send",
						title: "Always log evidence",
						description:
							"Log evidence here even when the infraction's own log was edited to show it.",
						on: "Always logs evidence",
						off: "Logs evidence when an infraction's log can't be edited"
					}
				],
				messages: [
					["logging.evidence_added", "Evidence added"],
					["logging.evidence_deleted", "Evidence deleted"],
					["evidence.stored", "Message in the evidence channel"]
				]
			},
			{
				key: "quick_mutes",
				title: "Quick mutes",
				description: "Mutes done by reacting to a message.",
				events: [],
				ignores: ["ignored_channels", "ignored_users", "ignored_roles"],
				messages: [["logging.quick_mute_done", "Quick mute"]]
			},
			{
				key: "quick_purges",
				title: "Quick purges",
				description: "Purges done by reacting to a message.",
				events: [],
				ignores: ["ignored_channels", "ignored_users", "ignored_roles"],
				messages: [["logging.quick_purge_done", "Quick purge"]]
			},
			{
				key: "reports",
				title: "Message reports",
				description:
					"Reports that were resolved, disregarded or closed automatically, with the reported message and who reviewed it.",
				events: [],
				ignores: [],
				messages: [["logging.report_reviewed", "Report reviewed"]]
			},
			{
				key: "ban_requests",
				title: "Ban requests",
				description:
					"Ban requests that were accepted, denied, disregarded or closed automatically, and who reviewed them.",
				events: [],
				ignores: [],
				messages: [["logging.ban_request_reviewed", "Ban request reviewed"]]
			}
		]
	},
	{
		label: "Server activity",
		categories: [
			{
				key: "messages",
				title: "Messages",
				description: "Messages that are deleted or edited.",
				events: [
					["Delete", "Deleted"],
					["Update", "Edited"],
					["BulkDelete", "Bulk deleted"]
				],
				ignores: ["ignored_channels", "ignored_users", "ignored_roles"],
				switches: [
					{
						key: "ignore_bots",
						title: "Ignore bots",
						description:
							"Don't log bots' and webhooks' deleted or edited messages. Bulk deletes still list them.",
						on: "ignores bots",
						off: ""
					}
				],
				messages: [
					["logging.message_delete", "Deleted"],
					["logging.message_update", "Edited"],
					["logging.message_bulk_delete", "Bulk deleted"]
				]
			},
			{
				key: "members",
				title: "Members",
				description: "Members joining, leaving, and changing their nickname or roles.",
				events: [
					["Join", "Joined"],
					["Leave", "Left"],
					["Update", "Changed"]
				],
				ignores: ["ignored_users", "ignored_roles"],
				switches: [
					{
						key: "ignore_bots",
						title: "Ignore bots",
						description: "Don't log bots joining, leaving or changing.",
						on: "ignores bots",
						off: ""
					}
				],
				messages: [
					["logging.member_join", "Joined"],
					["logging.member_leave", "Left"],
					["logging.member_update", "Changed"]
				]
			},
			{
				key: "channels",
				title: "Channels",
				description: "Channels being created, changed or deleted.",
				events: CHANGES,
				ignores: ["ignored_channels"],
				messages: [
					["logging.channel_create", "Created"],
					["logging.channel_update", "Changed"],
					["logging.channel_delete", "Deleted"]
				]
			},
			{
				key: "roles",
				title: "Roles",
				description: "Roles being created, changed or deleted.",
				events: CHANGES,
				ignores: ["ignored_roles"],
				messages: [
					["logging.role_create", "Created"],
					["logging.role_update", "Changed"],
					["logging.role_delete", "Deleted"]
				]
			}
		]
	},
	{
		label: "Protection",
		categories: [
			{
				key: "automod",
				title: "Auto Moderation alerts",
				description:
					"Alerts from Auto Moderation rules, and from Discord's own AutoMod.",
				events: [],
				ignores: [],
				messages: []
			},
			{
				key: "join_protection",
				title: "Join protection",
				description: "Members screened as they join, and raids starting and ending.",
				events: [],
				ignores: [],
				messages: [
					["logging.join_screened", "Member screened"],
					["logging.raid_detected", "Raid started"],
					["logging.raid_ended", "Raid ended"]
				]
			},
			{
				key: "name_filter",
				title: "Name filter",
				description: "Members whose names the name filter changed.",
				events: [],
				ignores: [],
				messages: [["logging.name_filtered", "Name changed"]]
			},
			{
				key: "detection",
				title: "Detection cases",
				description: "Cases that detection opens.",
				events: [],
				ignores: [],
				messages: [["logging.detection_case", "Case opened"]]
			}
		]
	}
];

/**
 * What each exclusion list is called.
 */
export const IGNORE_LABELS: Readonly<Record<IgnoreList, string>> = {
	ignored_channels: "Ignored channels",
	ignored_users: "Ignored members",
	ignored_roles: "Ignored roles"
};

const CATEGORY_OF_MESSAGE = new Map(
	LOG_SECTIONS.flatMap(section =>
		section.categories.flatMap(category =>
			category.messages.map(([key]) => [key, category.key] as const)
		)
	)
);

/**
 * The error log's failures to post each category's logs, newest first, so a card can say its
 * channel isn't working.
 */
export function failuresByCategory(
	errors: readonly DashboardBotError[]
): ReadonlyMap<LogCategory, readonly DashboardBotError[]> {
	const result = new Map<LogCategory, DashboardBotError[]>();

	for (const error of errors) {
		const category = error.responseKey
			? CATEGORY_OF_MESSAGE.get(error.responseKey)
			: undefined;

		if (category) result.set(category, [...(result.get(category) ?? []), error]);
	}

	for (const list of result.values())
		list.sort((left, right) => right.lastSeenAt.localeCompare(left.lastSeenAt));

	return result;
}

/**
 * The address a picked channel is saved with. Saving swaps it for a webhook made in that channel.
 */
export function pendingWebhook(channelId: string) {
	return { channel_id: channelId, url: `https://dashboard.invalid/delivery/${channelId}` };
}

/**
 * A category's settings, loosely: every category has channels, some have events and ignore lists.
 */
export interface CategorySettings {
	webhooks: { channel_id: string; url: string }[];
	events?: string[];
	ignored_channels?: string[];
	ignored_users?: string[];
	ignored_roles?: string[];
	always_send?: boolean;
	ignore_bots?: boolean;
}

/**
 * The line a card shows while closed, such as "Logs deleted and edited · ignores 2 channels".
 */
export function describe(info: LogCategoryInfo, settings: CategorySettings): string {
	const parts: string[] = [];

	if (info.events.length) {
		const events = settings.events ?? [];
		const names = info.events
			.filter(([name]) => events.includes(name))
			.map(([, label]) => label);

		parts.push(
			!names.length
				? "Logs nothing"
				: names.length === info.events.length
					? "Logs everything"
					: `Logs ${names.join(", ").toLowerCase()} only`
		);
	}

	for (const list of info.ignores) {
		const count = settings[list]?.length ?? 0;

		if (count)
			parts.push(
				`ignores ${count} ${list === "ignored_channels" ? "channel" : list === "ignored_users" ? "member" : "role"}${count === 1 ? "" : "s"}`
			);
	}

	for (const entry of info.switches ?? []) {
		const text = settings[entry.key] ? entry.on : entry.off;

		if (text) parts.push(text);
	}

	const text = parts.join(" · ") || "Nothing ignored";

	return text.charAt(0).toUpperCase() + text.slice(1);
}
