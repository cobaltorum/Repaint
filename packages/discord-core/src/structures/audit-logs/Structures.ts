import type {
	AuditLogEvent,
	AuditLogOptionsType,
	AuditLogRuleTriggerType,
	Snowflake
} from "@discordjs/core";
import type { ApplicationCommand } from "../application-commands/index.js";
import type { AutoModerationRule } from "../automoderation/index.js";
import type { Channel } from "../channels/index.js";
import type { Integration } from "../guilds/index.js";
import type { GuildScheduledEvent } from "../scheduled-events/index.js";
import type { User } from "../users/index.js";
import type { Webhook } from "../webhooks/index.js";

/**
 * A property change recorded in an audit-log entry.
 */
export type AuditLogChange = {
	/**
	 * The API field that changed.
	 */
	key: string;

	/**
	 * The value after the change.
	 */
	newValue: unknown;

	/**
	 * The value before the change.
	 */
	oldValue: unknown;
};

/**
 * Action-specific metadata attached to an audit-log entry.
 */
export type AuditLogOptions = {
	/**
	 * The auto-moderation rule name.
	 */
	autoModerationRuleName: string | null;

	/**
	 * The auto-moderation trigger type.
	 */
	autoModerationRuleTriggerType: AuditLogRuleTriggerType | null;

	/**
	 * The number of inactive days used by a prune.
	 */
	deleteMemberDays: number | null;

	/**
	 * The number of members removed by a prune.
	 */
	membersRemoved: number | null;

	/**
	 * The channel in which the action occurred.
	 */
	channelId: Snowflake | null;

	/**
	 * The message targeted by the action.
	 */
	messageId: Snowflake | null;

	/**
	 * The number of entities targeted by the action.
	 */
	count: number | null;

	/**
	 * The overwritten role or member ID.
	 */
	id: Snowflake | null;

	/**
	 * The overwrite target type.
	 */
	type: AuditLogOptionsType | null;

	/**
	 * The overwritten role name.
	 */
	roleName: string | null;

	/**
	 * The integration type that performed the action.
	 */
	integrationType: string | null;

	/**
	 * The application whose command permissions were targeted.
	 */
	applicationId: Snowflake | null;

	/**
	 * The new voice-channel status.
	 */
	status: string | null;
};

/**
 * One entry in a guild audit log.
 */
export type AuditLogEntry = {
	/**
	 * The guild in which the action occurred.
	 */
	guildId: Snowflake;

	/**
	 * The audit-log entry ID.
	 */
	id: Snowflake;

	/**
	 * The affected entity ID.
	 */
	targetId: string | null;

	/**
	 * Changes recorded for the target.
	 */
	changes: AuditLogChange[];

	/**
	 * The user who performed the action.
	 */
	userId: Snowflake | null;

	/**
	 * The type of action that occurred.
	 */
	actionType: AuditLogEvent;

	/**
	 * Action-specific metadata.
	 */
	options: AuditLogOptions | null;

	/**
	 * The audit-log reason.
	 */
	reason: string | null;

	/**
	 * The timestamp encoded in the entry ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the entry ID.
	 */
	createdAt: Date;
};

/**
 * A guild audit-log response and its referenced entities.
 */
export type AuditLog = {
	/**
	 * Application commands referenced by the log.
	 */
	applicationCommands: ApplicationCommand[];

	/**
	 * Webhooks referenced by the log.
	 */
	webhooks: Webhook[];

	/**
	 * Users referenced by the log.
	 */
	users: User[];

	/**
	 * Entries in the audit log.
	 */
	entries: AuditLogEntry[];

	/**
	 * Auto-moderation rules referenced by the log.
	 */
	autoModerationRules: AutoModerationRule[];

	/**
	 * Integrations referenced by the log.
	 */
	integrations: Integration[];

	/**
	 * Threads referenced by the log.
	 */
	threads: Channel[];

	/**
	 * Scheduled events referenced by the log.
	 */
	guildScheduledEvents: GuildScheduledEvent[];
};
