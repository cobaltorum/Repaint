import { z } from "zod";

import type { DashboardChannelName, DashboardPerson } from "./Cases.js";

/**
 * What an audit log entry is about.
 */
export const DASHBOARD_AUDIT_KINDS = [
	"Punishment",
	"Deletion",
	"Review",
	"Lock",
	"Change"
] as const;

/**
 * What an audit log entry is about.
 */
export type DashboardAuditKind = (typeof DASHBOARD_AUDIT_KINDS)[number];

/**
 * Who or what took an action.
 */
export const DASHBOARD_AUDIT_ACTOR_TYPES = [
	"Moderator",
	"Flow",
	"Automod",
	"Threshold",
	"JoinProtection",
	"Repaint"
] as const;

/**
 * Who or what took an action.
 */
export type DashboardAuditActorType = (typeof DASHBOARD_AUDIT_ACTOR_TYPES)[number];

/**
 * Every action an entry can name, with what it's about. An entry never holds what a message or a
 * report said.
 */
export const DASHBOARD_AUDIT_ACTIONS = {
	warn: "Punishment",
	mute: "Punishment",
	kick: "Punishment",
	ban: "Punishment",
	unmute: "Punishment",
	unban: "Punishment",
	/** A record of a punishment was deleted, lifting the punishment or not. */
	infraction_deleted: "Punishment",
	/** A member's records were cleared at once, as one entry. */
	infractions_cleared: "Punishment",
	/** AI Auto Moderation took back a punishment of its own. */
	punishment_undone: "Punishment",
	message_deleted: "Deletion",
	messages_purged: "Deletion",
	case_confirmed: "Review",
	case_dismissed: "Review",
	/** A moderator moved a case to another flow. */
	case_moved: "Review",
	/** A moderator flagged a member or message to a flow. */
	case_flagged: "Review",
	/** A moderator removed a link between two accounts. */
	link_removed: "Review",
	report_resolved: "Review",
	report_disregarded: "Review",
	ban_request_accepted: "Review",
	ban_request_denied: "Review",
	ban_request_disregarded: "Review",
	/** A ban from elsewhere closed a waiting ban request. */
	ban_request_closed: "Review",
	channel_locked: "Lock",
	channel_unlocked: "Lock",
	lockdown_started: "Lock",
	lockdown_ended: "Lock",
	plugin_app_connected: "Change",
	plugin_app_disconnected: "Change",
	plugin_kind_on: "Change",
	plugin_kind_off: "Change",
	plugin_key_made: "Change",
	plugin_key_rotated: "Change",
	plugin_key_revoked: "Change",
	plugin_webhook_set: "Change",
	plugin_webhook_removed: "Change"
} as const satisfies Record<string, DashboardAuditKind>;

/**
 * An action an entry can name.
 */
export type DashboardAuditAction = keyof typeof DASHBOARD_AUDIT_ACTIONS;

/**
 * What an entry can point to.
 */
export type DashboardAuditReference = "infraction" | "case" | "report" | "ban_request";

/**
 * What the dashboard and an export call each kind.
 */
export const AUDIT_KIND_LABELS: Readonly<Record<DashboardAuditKind, string>> = {
	Punishment: "Punishments",
	Deletion: "Deleted messages",
	Review: "Reviews",
	Lock: "Locks",
	Change: "Changes"
};

/**
 * What the dashboard and an export call each kind of actor.
 */
export const AUDIT_ACTOR_LABELS: Readonly<Record<DashboardAuditActorType, string>> = {
	Moderator: "A moderator",
	Flow: "An AI Auto Moderation flow",
	Automod: "Automod",
	Threshold: "A punishment threshold",
	JoinProtection: "Join protection",
	Repaint: "Repaint"
};

/**
 * What the dashboard and an export call each action.
 */
export const AUDIT_ACTION_LABELS: Readonly<Record<DashboardAuditAction, string>> = {
	warn: "Warned",
	mute: "Muted",
	kick: "Kicked",
	ban: "Banned",
	unmute: "Unmuted",
	unban: "Unbanned",
	infraction_deleted: "Deleted a punishment's record",
	infractions_cleared: "Cleared punishment records",
	punishment_undone: "Undid a punishment",
	message_deleted: "Deleted messages",
	messages_purged: "Purged messages",
	case_confirmed: "Confirmed a case",
	case_dismissed: "Marked a case a false positive",
	case_moved: "Moved a case to another flow",
	case_flagged: "Flagged to a flow",
	link_removed: "Removed a link between accounts",
	report_resolved: "Resolved a member report",
	report_disregarded: "Disregarded a member report",
	ban_request_accepted: "Accepted a ban request",
	ban_request_denied: "Denied a ban request",
	ban_request_disregarded: "Disregarded a ban request",
	ban_request_closed: "Closed a ban request",
	channel_locked: "Locked a channel",
	channel_unlocked: "Unlocked a channel",
	lockdown_started: "Started a lockdown",
	lockdown_ended: "Ended a lockdown",
	plugin_app_connected: "Connected a plugin app",
	plugin_app_disconnected: "Disconnected a plugin app",
	plugin_kind_on: "Turned on a plugin signal",
	plugin_kind_off: "Turned off a plugin signal",
	plugin_key_made: "Made a plugin key",
	plugin_key_rotated: "Rotated a plugin key",
	plugin_key_revoked: "Revoked a plugin key",
	plugin_webhook_set: "Set a plugin webhook",
	plugin_webhook_removed: "Removed a plugin webhook"
};

/**
 * A Discord ID.
 */
const Snowflake = z.string().regex(/^\d{17,20}$/);

/**
 * A time, in milliseconds since 1970, that the database can hold.
 */
const Time = z.number().int().min(0).max(8_000_000_000_000);

/**
 * Which entries to list or export, the newest first.
 */
export const DashboardAuditFilter = z.object({
	/** Only entries of this kind. */
	kind: z.enum(DASHBOARD_AUDIT_KINDS).optional(),

	/** Only what this kind of actor did. */
	actorType: z.enum(DASHBOARD_AUDIT_ACTOR_TYPES).optional(),

	/** Only what this person did. */
	moderatorId: Snowflake.optional(),

	/** Only what was done to this member or user. */
	memberId: Snowflake.optional(),

	/** The earliest time of a listed entry. */
	from: Time.optional(),

	/** Listed entries are from before this. */
	before: Time.optional()
});

/**
 * Which entries to list or export.
 */
export type DashboardAuditFilter = z.infer<typeof DashboardAuditFilter>;

/**
 * The most entries one export holds, the newest that match.
 */
export const MAX_EXPORTED_AUDIT_ENTRIES = 10_000;

/**
 * One entry of the audit log. Times are in milliseconds since 1970.
 */
export interface DashboardAuditEntry {
	/** The entry's ID. */
	readonly id: number;

	/** When it happened. */
	readonly at: number;

	/** What it's about. */
	readonly kind: DashboardAuditKind;

	/** What was done. */
	readonly action: DashboardAuditAction;

	/** Who or what did it. */
	readonly actor: {
		/** What kind of actor. */
		readonly type: DashboardAuditActorType;

		/** The person, for a moderator. */
		readonly person: DashboardPerson | null;

		/** The flow's, rule's, or custom command's name. */
		readonly name: string | null;
	};

	/** The member or user it was done to. */
	readonly target: DashboardPerson | null;

	/** The channel, named only where the viewer can see it. */
	readonly channel: DashboardChannelName | null;

	/** The record it's about. */
	readonly reference: { readonly type: DashboardAuditReference; readonly id: number } | null;

	/** The reason a moderator or the settings gave. */
	readonly reason: string | null;

	/** How many messages, channels, or records it covered. */
	readonly count: number | null;

	/** When what it did ends. */
	readonly until: number | null;

	/** A few words of Repaint's own. */
	readonly note: string | null;
}

/**
 * One page of the audit log.
 */
export interface DashboardAuditLog {
	/** The entries, the newest first. */
	readonly entries: readonly DashboardAuditEntry[];

	/** How many match, over every page. */
	readonly total: number;

	/** The page, which is the last one when the one asked for is past it. */
	readonly page: number;

	/** How many entries a page lists. */
	readonly pageSize: number;

	/** How many days the server's plan keeps entries. */
	readonly retentionDays: number;
}

/**
 * The audit log written as a CSV file.
 */
export interface DashboardAuditExport {
	/** The file. */
	readonly csv: string;

	/** How many entries it holds. */
	readonly count: number;

	/** How many matched, which is more than it holds when it was cut short. */
	readonly total: number;
}
