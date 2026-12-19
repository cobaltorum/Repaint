import { InviteFlags } from "@discordjs/core";
import { BitField, createBitFieldFlags, type BitFieldResolvable } from "./BitField.js";

/**
 * A named invite flag exposed by Discord.
 */
type Flag = keyof typeof InviteFlags;

/**
 * Resolves and inspects flags attached to a Discord invite.
 */
export class InviteFlagsBitField extends BitField<Flag> {
	/**
	 * The bigint representation of Discord's invite flags.
	 */
	public static readonly Flags = createBitFieldFlags<Flag>(InviteFlags);

	/**
	 * Constructs a new invite flags bit field.
	 *
	 * @param bits The flags to include.
	 */
	public constructor(bits?: BitFieldResolvable<Flag>) {
		super(InviteFlagsBitField.Flags, bits);
	}
}
