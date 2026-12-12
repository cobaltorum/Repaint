import type { APIWebhook } from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";
import type Client from "../../Client.js";
import type { Webhook } from "./Structures.js";

/**
 * Transforms a Discord webhook.
 *
 * @param client The client that owns the webhook.
 * @param data The raw webhook.
 * @returns The normalized webhook.
 */
export function transformWebhook(client: Client, data: APIWebhook): Webhook {
	const createdTimestamp = DiscordSnowflake.timestampFrom(data.id);

	return {
		id: data.id,
		type: data.type,
		guildId: data.guild_id ?? null,
		channelId: data.channel_id,
		user: data.user ? client.state.users.upsert(data.user.id, data.user) : null,
		name: data.name,
		avatar: data.avatar,
		token: data.token ?? null,
		applicationId: data.application_id,
		sourceGuildId: data.source_guild?.id ?? null,
		sourceGuildName: data.source_guild?.name ?? null,
		sourceChannelId: data.source_channel?.id ?? null,
		sourceChannelName: data.source_channel?.name ?? null,
		url: data.url ?? null,
		createdTimestamp,
		createdAt: new Date(createdTimestamp),
		/**
		 * Returns the webhook avatar URL.
		 *
		 * @returns The avatar URL, or `null` when no avatar is set.
		 */
		avatarURL(): string | null {
			return this.avatar ? client.rest.cdn.avatar(this.id, this.avatar) : null;
		}
	};
}
