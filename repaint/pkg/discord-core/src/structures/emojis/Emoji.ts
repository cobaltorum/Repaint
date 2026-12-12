import type { Snowflake } from "@discordjs/core";
import type { User } from "../users/index.js";

/**
 * A custom or Unicode Discord emoji.
 */
export type Emoji = {
	/**
	 * The custom emoji ID, or `null` for a Unicode emoji.
	 */
	id: Snowflake | null;

	/**
	 * The custom emoji name or Unicode character.
	 */
	name: string | null;

	/**
	 * The guild that owns the emoji when known.
	 */
	guildId: Snowflake | null;

	/**
	 * Role IDs allowed to use the emoji.
	 */
	roleIds: Snowflake[];

	/**
	 * The user who created the emoji.
	 */
	user: User | null;

	/**
	 * Whether the emoji must be wrapped in colons.
	 */
	requireColons: boolean;

	/**
	 * Whether an integration manages the emoji.
	 */
	managed: boolean;

	/**
	 * Whether the emoji is animated.
	 */
	animated: boolean;

	/**
	 * Whether the emoji is currently usable.
	 */
	available: boolean;

	/**
	 * The timestamp encoded in the emoji ID.
	 */
	createdTimestamp: number | null;

	/**
	 * The date encoded in the emoji ID.
	 */
	createdAt: Date | null;

	/**
	 * Produces the emoji's Discord mention or Unicode representation.
	 *
	 * @returns A displayable emoji string.
	 */
	toString(): string;
};
