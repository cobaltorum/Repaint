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

export type LogWebhook = z.infer<typeof LogWebhookSchema>;

/** The most channels one kind of log can go to. */
export const MaximumLogChannels = 5;

const LogDestinationSchema = z.object({
	/**
	 * Where this category is logged, with every log sent to each. An empty list disables it.
	 */
	webhooks: z
		.array(LogWebhookSchema)
		.max(MaximumLogChannels)
		.refine(
			webhooks =>
				new Set(webhooks.map(webhook => webhook.channel_id)).size === webhooks.length,
			"Each channel can only be picked once."
		)
		.default([])
});

const QuickActionLogSchema = LogDestinationSchema.extend({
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

	quick_mutes: QuickActionLogSchema.prefault({}),

	quick_purges: QuickActionLogSchema.prefault({}),

	/**
	 * What moderators see after a quick mute: its result, the purged messages as a file, and why
	 * one couldn't run. Kept apart from the quick mute logs.
	 */
	quick_mute_results: LogDestinationSchema.prefault({}),

	/** What moderators see after a quick purge, like the quick mute results. */
	quick_purge_results: LogDestinationSchema.prefault({}),

	/** Message reports once they're closed, by a reviewer or by Repaint. */
	reports: LogDestinationSchema.prefault({}),

	/** Ban requests once they're closed, by a reviewer or by Repaint. */
	ban_requests: LogDestinationSchema.prefault({}),

	/**
	 * The message telling a requester how their ban request went. When it's unset, it's posted in
	 * the review channel.
	 */
	ban_request_results: LogDestinationSchema.prefault({}),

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

/**
 * Gives each log category its list of channels, and quick mutes and purges their own categories,
 * whenever a config is read: older configs held one channel per category, and one category for
 * both. Like the dictionary migration, it never throws and leaves what it doesn't recognize alone.
 *
 * @param config The config as stored or sent, of any shape.
 * @returns The config with its log channels moved, or the same value when it has no log settings.
 */
export function migrateLogChannels(config: unknown): unknown {
	if (!isRecord(config) || !isRecord(config.logging)) return config;

	const { quick_actions: actions, quick_action_results: results, ...current } = config.logging;
	const categories = {
		...(actions === undefined ? {} : { quick_mutes: actions, quick_purges: actions }),
		...(results === undefined
			? {}
			: { quick_mute_results: results, quick_purge_results: results }),
		...current
	};

	return {
		...config,
		logging: Object.fromEntries(
			Object.entries(categories).map(([name, settings]) => {
				if (!isRecord(settings) || !("webhook" in settings)) return [name, settings];

				const { webhook, ...rest } = settings;

				return [name, { webhooks: webhook ? [webhook] : [], ...rest }];
			})
		)
	};
}

/**
 * Checks whether a value is an object with named settings.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
