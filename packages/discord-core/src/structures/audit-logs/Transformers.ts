import type {
	APIAuditLog,
	APIAuditLogChange,
	APIAuditLogEntry,
	APIAuditLogOptions,
	Snowflake
} from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";
import type Client from "../../Client.js";
import { transformApplicationCommand } from "../application-commands/index.js";
import { transformAutoModerationRule } from "../automoderation/index.js";
import { transformChannel } from "../channels/index.js";
import { transformIntegration } from "../guilds/index.js";
import { transformGuildScheduledEvent } from "../scheduled-events/index.js";
import { transformWebhook } from "../webhooks/index.js";
import type { AuditLog, AuditLogChange, AuditLogEntry, AuditLogOptions } from "./Structures.js";

/**
 * Transforms an audit-log property change.
 *
 * @param data The raw audit-log change.
 * @returns The normalized audit-log change.
 */
export function transformAuditLogChange(data: APIAuditLogChange): AuditLogChange {
	return {
		key: data.key,
		newValue: "new_value" in data ? (data.new_value ?? null) : null,
		oldValue: "old_value" in data ? (data.old_value ?? null) : null
	};
}

/**
 * Transforms action-specific audit-log metadata.
 *
 * @param data The raw audit-log options.
 * @returns The normalized audit-log options.
 */
export function transformAuditLogOptions(data: APIAuditLogOptions): AuditLogOptions {
	return {
		autoModerationRuleName: data.auto_moderation_rule_name ?? null,
		autoModerationRuleTriggerType: data.auto_moderation_rule_trigger_type ?? null,
		deleteMemberDays: parseOptionalInteger(data.delete_member_days),
		membersRemoved: parseOptionalInteger(data.members_removed),
		channelId: data.channel_id ?? null,
		messageId: data.message_id ?? null,
		count: parseOptionalInteger(data.count),
		id: data.id ?? null,
		type: data.type ?? null,
		roleName: data.role_name ?? null,
		integrationType: data.integration_type ?? null,
		applicationId: data.application_id ?? null,
		status: data.status ?? null
	};
}

/**
 * Transforms one audit-log entry.
 *
 * @param data The raw audit-log entry.
 * @param guildId The guild containing the entry.
 * @returns The normalized audit-log entry.
 */
export function transformAuditLogEntry(data: APIAuditLogEntry, guildId: Snowflake): AuditLogEntry {
	const createdTimestamp = DiscordSnowflake.timestampFrom(data.id);

	return {
		guildId,
		id: data.id,
		targetId: data.target_id,
		changes: (data.changes ?? []).map(transformAuditLogChange),
		userId: data.user_id,
		actionType: data.action_type,
		options: data.options ? transformAuditLogOptions(data.options) : null,
		reason: data.reason ?? null,
		createdTimestamp,
		createdAt: new Date(createdTimestamp)
	};
}

/**
 * Transforms a guild audit-log response.
 *
 * @param client The client that owns referenced entities.
 * @param data The raw audit-log response.
 * @param guildId The guild containing the audit log.
 * @returns The normalized audit log.
 */
export function transformAuditLog(client: Client, data: APIAuditLog, guildId: Snowflake): AuditLog {
	return {
		applicationCommands: data.application_commands.map(transformApplicationCommand),
		webhooks: data.webhooks.map(webhook => transformWebhook(client, webhook)),
		users: data.users.map(user => client.state.users.upsert(user.id, user)),
		entries: data.audit_log_entries.map(entry => transformAuditLogEntry(entry, guildId)),
		autoModerationRules: data.auto_moderation_rules.map(transformAutoModerationRule),
		integrations: data.integrations.map(integration =>
			transformIntegration(client, integration)
		),
		threads: data.threads.map(thread => transformChannel(client, thread)),
		guildScheduledEvents: data.guild_scheduled_events.map(event =>
			transformGuildScheduledEvent(client, event)
		)
	};
}

/**
 * Parses an optional integer represented by Discord as a string.
 *
 * @param value The string value to parse.
 * @returns The parsed integer, or `null` when absent.
 */
function parseOptionalInteger(value: string | undefined): number | null {
	return value === undefined ? null : Number.parseInt(value, 10);
}
