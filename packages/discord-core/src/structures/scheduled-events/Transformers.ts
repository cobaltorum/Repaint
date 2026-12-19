import type {
	APIGuildScheduledEvent,
	APIGuildScheduledEventEntityMetadata,
	APIGuildScheduledEventRecurrenceRule,
	APIGuildScheduledEventUser,
	Snowflake
} from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";
import type Client from "../../Client.js";
import { transformMember } from "../guilds/index.js";
import type {
	GuildScheduledEvent,
	GuildScheduledEventEntityMetadata,
	GuildScheduledEventRecurrenceRule,
	GuildScheduledEventUser
} from "./Structures.js";

/**
 * Transforms scheduled-event entity metadata.
 *
 * @param data The raw entity metadata.
 * @returns The normalized entity metadata.
 */
export function transformGuildScheduledEventEntityMetadata(
	data: APIGuildScheduledEventEntityMetadata
): GuildScheduledEventEntityMetadata {
	return {
		location: data.location ?? null
	};
}

/**
 * Transforms a scheduled-event recurrence rule.
 *
 * @param data The raw recurrence rule.
 * @returns The normalized recurrence rule.
 */
export function transformGuildScheduledEventRecurrenceRule(
	data: APIGuildScheduledEventRecurrenceRule
): GuildScheduledEventRecurrenceRule {
	const startTimestamp = Date.parse(data.start);
	const endTimestamp = data.end === null ? null : Date.parse(data.end);

	return {
		startTimestamp,
		startAt: new Date(startTimestamp),
		endTimestamp,
		endAt: endTimestamp === null ? null : new Date(endTimestamp),
		frequency: data.frequency,
		interval: data.interval,
		byWeekday: data.by_weekday ?? [],
		byNWeekday: data.by_n_weekday ?? [],
		byMonth: data.by_month ?? [],
		byMonthDay: data.by_month_day ?? [],
		byYearDay: data.by_year_day ?? [],
		count: data.count
	};
}

/**
 * Transforms a guild scheduled event.
 *
 * @param client The client that owns the event.
 * @param data The raw scheduled event.
 * @returns The normalized scheduled event.
 */
export function transformGuildScheduledEvent(
	client: Client,
	data: APIGuildScheduledEvent
): GuildScheduledEvent {
	const createdTimestamp = DiscordSnowflake.timestampFrom(data.id);
	const scheduledStartTimestamp = Date.parse(data.scheduled_start_time);
	const scheduledEndTimestamp = data.scheduled_end_time
		? Date.parse(data.scheduled_end_time)
		: null;

	return {
		id: data.id,
		guildId: data.guild_id,
		channelId: data.channel_id,
		creatorId: data.creator_id ?? null,
		creator: data.creator ? client.state.users.upsert(data.creator.id, data.creator) : null,
		createdTimestamp,
		createdAt: new Date(createdTimestamp),
		name: data.name,
		description: data.description ?? null,
		scheduledStartTimestamp,
		scheduledStartAt: new Date(scheduledStartTimestamp),
		scheduledEndTimestamp,
		scheduledEndAt: scheduledEndTimestamp === null ? null : new Date(scheduledEndTimestamp),
		privacyLevel: data.privacy_level,
		status: data.status,
		entityType: data.entity_type,
		entityId: data.entity_id,
		entityMetadata: data.entity_metadata
			? transformGuildScheduledEventEntityMetadata(data.entity_metadata)
			: null,
		userCount: data.user_count ?? null,
		image: data.image ?? null,
		recurrenceRule: data.recurrence_rule
			? transformGuildScheduledEventRecurrenceRule(data.recurrence_rule)
			: null,
		/**
		 * Returns the scheduled-event cover-image URL.
		 *
		 * @returns The cover-image URL, or `null` when no image is set.
		 */
		coverImageURL(): string | null {
			return this.image
				? client.rest.cdn.guildScheduledEventCover(this.id, this.image)
				: null;
		}
	};
}

/**
 * Transforms a user subscribed to a scheduled event.
 *
 * @param client The client that owns the user.
 * @param data The raw scheduled-event user.
 * @param guildId The guild containing the scheduled event.
 * @returns The normalized scheduled-event user.
 */
export function transformGuildScheduledEventUser(
	client: Client,
	data: APIGuildScheduledEventUser,
	guildId: Snowflake
): GuildScheduledEventUser {
	return {
		guildScheduledEventId: data.guild_scheduled_event_id,
		user: client.state.users.upsert(data.user.id, data.user),
		member: data.member
			? transformMember(client, { ...data.member, guild_id: guildId })
			: null
	};
}
