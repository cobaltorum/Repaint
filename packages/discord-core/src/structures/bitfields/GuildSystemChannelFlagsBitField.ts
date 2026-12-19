import { GuildSystemChannelFlags } from "@discordjs/core";
import { BitField, createBitFieldFlags, type BitFieldResolvable } from "./BitField.js";

/**
 * A named guild system channel flag exposed by Discord.
 */
type Flag = keyof typeof GuildSystemChannelFlags;

/**
 * Resolves and inspects flags attached to a Discord guild system channel.
 */
export class GuildSystemChannelFlagsBitField extends BitField<Flag> {
	/**
	 * The bigint representation of Discord's guild system channel flags.
	 */
	public static readonly Flags = createBitFieldFlags<Flag>(GuildSystemChannelFlags);

	/**
	 * Constructs a new guild system channel flags bit field.
	 *
	 * @param bits The flags to include.
	 */
	public constructor(bits?: BitFieldResolvable<Flag>) {
		super(GuildSystemChannelFlagsBitField.Flags, bits);
	}
}
