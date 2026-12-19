import { UnfurledMediaItemFlags } from "@discordjs/core";

import { BitField, createBitFieldFlags, type BitFieldResolvable } from "./BitField.js";

/**
 * A Discord unfurled media item flag name.
 */
type UnfurledMediaItemFlag = keyof typeof UnfurledMediaItemFlags;

/**
 * Bit masks for Discord unfurled media item flags.
 */
const flags = createBitFieldFlags<UnfurledMediaItemFlag>(UnfurledMediaItemFlags);

/**
 * A bit field for Discord unfurled media item flags.
 */
export class UnfurledMediaItemFlagsBitField extends BitField<UnfurledMediaItemFlag> {
	/**
	 * Creates an unfurled media item flags bit field.
	 *
	 * @param bits The initial unfurled media item flags.
	 */
	public constructor(bits?: BitFieldResolvable<UnfurledMediaItemFlag>) {
		super(flags, bits);
	}
}
