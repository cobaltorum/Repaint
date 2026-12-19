import type {
	GuildScheduledEventEntityType,
	GuildScheduledEventPrivacyLevel,
	GuildScheduledEventRecurrenceRuleFrequency,
	GuildScheduledEventRecurrenceRuleMonth,
	GuildScheduledEventRecurrenceRuleWeekday,
	GuildScheduledEventStatus,
	Snowflake
} from "@discordjs/core";
import type { Member } from "../guilds/index.js";
import type { User } from "../users/index.js";

/**
 * A weekday occurrence within a numbered week of a month.
 */
export type GuildScheduledEventRecurrenceRuleNWeekday = {
	/**
	 * The numbered week of the month.
	 */
	n: 1 | 2 | 3 | 4 | 5;

	/**
	 * The weekday within that week.
	 */
	day: GuildScheduledEventRecurrenceRuleWeekday;
};

/**
 * The recurrence configuration for a scheduled event.
 */
export type GuildScheduledEventRecurrenceRule = {
	/**
	 * The recurrence start timestamp.
	 */
	startTimestamp: number;

	/**
	 * The recurrence start date.
	 */
	startAt: Date;

	/**
	 * The recurrence end timestamp.
	 */
	endTimestamp: number | null;

	/**
	 * The recurrence end date.
	 */
	endAt: Date | null;

	/**
	 * How often the event recurs.
	 */
	frequency: GuildScheduledEventRecurrenceRuleFrequency;

	/**
	 * The spacing between occurrences in units of the frequency.
	 */
	interval: number;

	/**
	 * Weekdays on which the event recurs.
	 */
	byWeekday: GuildScheduledEventRecurrenceRuleWeekday[];

	/**
	 * Numbered weekdays on which the event recurs.
	 */
	byNWeekday: GuildScheduledEventRecurrenceRuleNWeekday[];

	/**
	 * Months in which the event recurs.
	 */
	byMonth: GuildScheduledEventRecurrenceRuleMonth[];

	/**
	 * Days of the month on which the event recurs.
	 */
	byMonthDay: number[];

	/**
	 * Days of the year on which the event recurs.
	 */
	byYearDay: number[];

	/**
	 * The maximum number of occurrences.
	 */
	count: number | null;
};

/**
 * Metadata describing the entity that hosts a scheduled event.
 */
export type GuildScheduledEventEntityMetadata = {
	/**
	 * The location of an externally hosted event.
	 */
	location: string | null;
};

/**
 * An event scheduled within a guild.
 */
export type GuildScheduledEvent = {
	/**
	 * The scheduled-event ID.
	 */
	id: Snowflake;

	/**
	 * The guild containing the event.
	 */
	guildId: Snowflake;

	/**
	 * The channel hosting the event.
	 */
	channelId: Snowflake | null;

	/**
	 * The user who created the event.
	 */
	creatorId: Snowflake | null;

	/**
	 * The cached creator, when Discord supplied it.
	 */
	creator: User | null;

	/**
	 * The timestamp encoded in the event ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the event ID.
	 */
	createdAt: Date;

	/**
	 * The event name.
	 */
	name: string;

	/**
	 * The event description.
	 */
	description: string | null;

	/**
	 * The scheduled start timestamp.
	 */
	scheduledStartTimestamp: number;

	/**
	 * The scheduled start date.
	 */
	scheduledStartAt: Date;

	/**
	 * The scheduled end timestamp.
	 */
	scheduledEndTimestamp: number | null;

	/**
	 * The scheduled end date.
	 */
	scheduledEndAt: Date | null;

	/**
	 * The event privacy level.
	 */
	privacyLevel: GuildScheduledEventPrivacyLevel;

	/**
	 * The current event status.
	 */
	status: GuildScheduledEventStatus;

	/**
	 * The type of entity hosting the event.
	 */
	entityType: GuildScheduledEventEntityType;

	/**
	 * The hosting entity ID.
	 */
	entityId: Snowflake | null;

	/**
	 * Metadata for the hosting entity.
	 */
	entityMetadata: GuildScheduledEventEntityMetadata | null;

	/**
	 * The number of users subscribed to the event.
	 */
	userCount: number | null;

	/**
	 * The event cover-image hash.
	 */
	image: string | null;

	/**
	 * The event recurrence configuration.
	 */
	recurrenceRule: GuildScheduledEventRecurrenceRule | null;

	/**
	 * Returns the event cover-image URL.
	 *
	 * @returns The cover-image URL, or `null` when the event has no image.
	 */
	coverImageURL(): string | null;
};

/**
 * A user subscribed to a scheduled event.
 */
export type GuildScheduledEventUser = {
	/**
	 * The scheduled event to which the user subscribed.
	 */
	guildScheduledEventId: Snowflake;

	/**
	 * The subscribed user.
	 */
	user: User;

	/**
	 * The user's guild member, when supplied.
	 */
	member: Member | null;
};
