import { z } from "zod";

const DiscordId = z.string().regex(/^\d{17,20}$/);

/**
 * A Discord webhook used to deliver logs. Tokens are kept on the backend.
 */
export const LogWebhookSchema = z.object({
	/**
	 * The full webhook URL, including its token.
	 */
	url: z.url(),

	/**
	 * The channel containing the webhook.
	 */
	channel_id: DiscordId
});

const LogDestinationSchema = z.object({
	/**
	 * The destination for this category, or null to disable it.
	 */
	webhook: LogWebhookSchema.nullable().default(null)
});

/**
 * Independent logging destinations and exclusions. An empty event list disables a category.
 */
export const LoggingConfigSchema = z.object({
	/**
	 * The shared destination for advanced and native AutoMod Alert actions.
	 */
	automod: LogDestinationSchema.prefault({}),

	infractions: LogDestinationSchema.extend({
		/**
		 * The target member IDs whose logs are excluded.
		 */
		ignored_users: z.array(DiscordId).max(500).default([]),

		/**
		 * Roles whose changes or cached members are excluded from this category.
		 */
		ignored_roles: z.array(DiscordId).max(500).default([])
	}).prefault({}),

	/**
	 * Evidence added to or deleted from infractions. When it's unset, an evidence log that
	 * replaces a failed edit of the infraction's log goes to the infractions destination.
	 */
	evidence: LogDestinationSchema.extend({
		/**
		 * Whether to send the evidence log even when the infraction's log was edited to show it.
		 */
		always_send: z.boolean().default(false)
	}).prefault({}),

	quick_actions: LogDestinationSchema.extend({
		/**
		 * Channels and categories whose descendant channels and threads are excluded.
		 */
		ignored_channels: z.array(DiscordId).max(500).default([]),

		/**
		 * The target member IDs whose logs are excluded.
		 */
		ignored_users: z.array(DiscordId).max(500).default([]),

		/**
		 * Roles whose changes or cached members are excluded from this category.
		 */
		ignored_roles: z.array(DiscordId).max(500).default([])
	}).prefault({}),

	/**
	 * What moderators see after a quick action: its result, the purged messages as a file, and
	 * why one couldn't run. Kept apart from the quick action logs.
	 */
	quick_action_results: LogDestinationSchema.prefault({}),

	messages: LogDestinationSchema.extend({
		/**
		 * The event types recorded by this category. An empty list disables it.
		 */
		events: z
			.array(z.enum(["Delete", "Update", "BulkDelete"]))
			.default(["Delete", "Update", "BulkDelete"]),

		/**
		 * Whether bots' and webhooks' logs are excluded.
		 */
		ignore_bots: z.boolean().default(false),

		/**
		 * Channels and categories whose descendant channels and threads are excluded.
		 */
		ignored_channels: z.array(DiscordId).max(500).default([]),

		/**
		 * The target member IDs whose logs are excluded.
		 */
		ignored_users: z.array(DiscordId).max(500).default([]),

		/**
		 * Roles whose changes or cached members are excluded from this category.
		 */
		ignored_roles: z.array(DiscordId).max(500).default([])
	}).prefault({}),

	members: LogDestinationSchema.extend({
		/**
		 * The event types recorded by this category. An empty list disables it.
		 */
		events: z.array(z.enum(["Join", "Leave", "Update"])).default(["Join", "Leave", "Update"]),

		/**
		 * Whether bots' and webhooks' logs are excluded.
		 */
		ignore_bots: z.boolean().default(false),

		/**
		 * The target member IDs whose logs are excluded.
		 */
		ignored_users: z.array(DiscordId).max(500).default([]),

		/**
		 * Roles whose changes or cached members are excluded from this category.
		 */
		ignored_roles: z.array(DiscordId).max(500).default([])
	}).prefault({}),

	channels: LogDestinationSchema.extend({
		/**
		 * The event types recorded by this category. An empty list disables it.
		 */
		events: z
			.array(z.enum(["Create", "Update", "Delete"]))
			.default(["Create", "Update", "Delete"]),

		/**
		 * Channels and categories whose descendant channels and threads are excluded.
		 */
		ignored_channels: z.array(DiscordId).max(500).default([])
	}).prefault({}),

	join_protection: LogDestinationSchema.prefault({}),

	name_filter: LogDestinationSchema.prefault({}),

	/** AI Auto Moderation's cases, which never hold flagged content. */
	detection: LogDestinationSchema.prefault({}),

	roles: LogDestinationSchema.extend({
		/**
		 * The event types recorded by this category. An empty list disables it.
		 */
		events: z
			.array(z.enum(["Create", "Update", "Delete"]))
			.default(["Create", "Update", "Delete"]),

		/**
		 * Roles whose changes or cached members are excluded from this category.
		 */
		ignored_roles: z.array(DiscordId).max(500).default([])
	}).prefault({})
});
