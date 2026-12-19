import type { APIEmoji, Snowflake } from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";
import type Client from "../../Client.js";
import type { Emoji } from "./Emoji.js";

/**
 * Transforms a Discord emoji.
 *
 * @param client The client that owns the emoji.
 * @param data The raw emoji.
 * @param guildId The guild that owns the emoji when known.
 * @returns The normalized emoji.
 */
export function transformEmoji(
	client: Client,
	data: APIEmoji,
	guildId: Snowflake | null = null
): Emoji {
	const createdTimestamp = data.id ? DiscordSnowflake.timestampFrom(data.id) : null;

	return {
		id: data.id,
		name: data.name,
		guildId,
		roleIds: data.roles ?? [],
		user: data.user ? client.state.users.upsert(data.user.id, data.user) : null,
		requireColons: data.require_colons ?? false,
		managed: data.managed ?? false,
		animated: data.animated ?? false,
		available: data.available ?? true,
		createdTimestamp,
		createdAt: createdTimestamp === null ? null : new Date(createdTimestamp),
		/**
		 * Formats the emoji for use in Discord message content.
		 *
		 * @returns The formatted custom emoji, or the Unicode emoji name.
		 */
		toString(): string {
			if (!this.id) return this.name ?? "";
			return `<${this.animated ? "a" : ""}:${this.name ?? "_"}:${this.id}>`;
		}
	};
}
