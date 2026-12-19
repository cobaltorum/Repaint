import { MessageFlags } from "@discordjs/core";

import { BitField, createBitFieldFlags, type BitFieldResolvable } from "./BitField.js";

/**
 * A Discord message flag name.
 */
type MessageFlag = keyof typeof MessageFlags;

/**
 * Bit masks for Discord message flags.
 */
const flags = createBitFieldFlags<MessageFlag>(MessageFlags);

/**
 * A bit field for Discord message flags.
 */
export class MessageFlagsBitField extends BitField<MessageFlag> {
	/**
	 * Creates a message flags bit field.
	 *
	 * @param bits The initial message flags.
	 */
	public constructor(bits?: BitFieldResolvable<MessageFlag>) {
		super(flags, bits);
	}
}
