import { ThreadMemberFlags } from "@discordjs/core";

import { BitField, createBitFieldFlags, type BitFieldResolvable } from "./BitField.js";

/**
 * A Discord thread member flag name.
 */
type ThreadMemberFlag = keyof typeof ThreadMemberFlags;

/**
 * Bit masks for Discord thread member flags.
 */
const flags = createBitFieldFlags<ThreadMemberFlag>(ThreadMemberFlags);

/**
 * A bit field for Discord thread member flags.
 */
export class ThreadMemberFlagsBitField extends BitField<ThreadMemberFlag> {
	/**
	 * Creates a thread member flags bit field.
	 *
	 * @param bits The initial thread member flags.
	 */
	public constructor(bits?: BitFieldResolvable<ThreadMemberFlag>) {
		super(flags, bits);
	}
}
