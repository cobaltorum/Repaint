import { RoleFlags } from "@discordjs/core";
import { BitField, createBitFieldFlags, type BitFieldResolvable } from "./BitField.js";

/**
 * A named role flag exposed by Discord.
 */
type Flag = keyof typeof RoleFlags;

/**
 * Resolves and inspects flags attached to a Discord role.
 */
export class RoleFlagsBitField extends BitField<Flag> {
	/**
	 * The bigint representation of Discord's role flags.
	 */
	public static readonly Flags = createBitFieldFlags<Flag>(RoleFlags);

	/**
	 * Constructs a new role flags bit field.
	 *
	 * @param bits The flags to include.
	 */
	public constructor(bits?: BitFieldResolvable<Flag>) {
		super(RoleFlagsBitField.Flags, bits);
	}
}
