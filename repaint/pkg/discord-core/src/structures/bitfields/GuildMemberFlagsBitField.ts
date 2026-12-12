import { GuildMemberFlags } from "@discordjs/core";
import { BitField, createBitFieldFlags, type BitFieldResolvable } from "./BitField.js";

/**
 * A named guild member flag exposed by Discord.
 */
type Flag = keyof typeof GuildMemberFlags;

/**
 * Resolves and inspects flags attached to a Discord guild member.
 */
export class GuildMemberFlagsBitField extends BitField<Flag> {
	/**
	 * The bigint representation of Discord's guild member flags.
	 */
	public static readonly Flags = createBitFieldFlags<Flag>(GuildMemberFlags);

	/**
	 * Constructs a new guild member flags bit field.
	 *
	 * @param bits The flags to include.
	 */
	public constructor(bits?: BitFieldResolvable<Flag>) {
		super(GuildMemberFlagsBitField.Flags, bits);
	}
}
