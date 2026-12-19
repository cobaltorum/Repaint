import type { Snowflake, WebhookType } from "@discordjs/core";
import type { User } from "../users/index.js";

/**
 * A Discord webhook.
 */
export type Webhook = {
	/**
	 * The webhook ID.
	 */
	id: Snowflake;

	/**
	 * The webhook type.
	 */
	type: WebhookType;

	/**
	 * The guild containing the webhook.
	 */
	guildId: Snowflake | null;

	/**
	 * The channel containing the webhook.
	 */
	channelId: Snowflake | null;

	/**
	 * The user who created the webhook.
	 */
	user: User | null;

	/**
	 * The webhook's default name.
	 */
	name: string | null;

	/**
	 * The webhook avatar hash.
	 */
	avatar: string | null;

	/**
	 * The webhook execution token.
	 */
	token: string | null;

	/**
	 * The application that created the webhook.
	 */
	applicationId: Snowflake | null;

	/**
	 * The source guild ID for a channel-follower webhook.
	 */
	sourceGuildId: Snowflake | null;

	/**
	 * The source guild name for a channel-follower webhook.
	 */
	sourceGuildName: string | null;

	/**
	 * The source channel ID for a channel-follower webhook.
	 */
	sourceChannelId: Snowflake | null;

	/**
	 * The source channel name for a channel-follower webhook.
	 */
	sourceChannelName: string | null;

	/**
	 * The execution URL returned by the OAuth2 webhook flow.
	 */
	url: string | null;

	/**
	 * The timestamp encoded in the webhook ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the webhook ID.
	 */
	createdAt: Date;

	/**
	 * Returns the webhook's avatar URL.
	 *
	 * @returns The avatar URL, or `null` when the webhook has no avatar.
	 */
	avatarURL(): string | null;
};
