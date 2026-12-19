import { ChannelFlags } from "@discordjs/core";

import { BitField, createBitFieldFlags, type BitFieldResolvable } from "./BitField.js";

/**
 * A Discord channel flag name.
 */
type ChannelFlag = keyof typeof ChannelFlags;

/**
 * Bit masks for Discord channel flags.
 */
const flags = createBitFieldFlags<ChannelFlag>(ChannelFlags);

/**
 * A bit field for Discord channel flags.
 */
export class ChannelFlagsBitField extends BitField<ChannelFlag> {
	/**
	 * Creates a channel flags bit field.
	 *
	 * @param bits The initial channel flags.
	 */
	public constructor(bits?: BitFieldResolvable<ChannelFlag>) {
		super(flags, bits);
	}
}
