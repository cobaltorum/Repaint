import { UserFlags } from "@discordjs/core";
import { BitField, createBitFieldFlags, type BitFieldResolvable } from "./BitField.js";

/**
 * A named user flag exposed by Discord.
 */
type Flag = keyof typeof UserFlags;

/**
 * Resolves and inspects flags attached to a Discord user.
 */
export class UserFlagsBitField extends BitField<Flag> {
	/**
	 * The bigint representation of Discord's user flags.
	 */
	public static readonly Flags = createBitFieldFlags<Flag>(UserFlags);

	/**
	 * Constructs a new user flags bit field.
	 *
	 * @param bits The flags to include.
	 */
	public constructor(bits?: BitFieldResolvable<Flag>) {
		super(UserFlagsBitField.Flags, bits);
	}
}
