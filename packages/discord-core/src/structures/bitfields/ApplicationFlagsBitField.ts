import { ApplicationFlags } from "@discordjs/core";

import { BitField, createBitFieldFlags, type BitFieldResolvable } from "./BitField.js";

/**
 * A Discord application flag name.
 */
type ApplicationFlag = keyof typeof ApplicationFlags;

/**
 * Bit masks for Discord application flags.
 */
const flags = createBitFieldFlags<ApplicationFlag>(ApplicationFlags);

/**
 * A bit field for Discord application flags.
 */
export class ApplicationFlagsBitField extends BitField<ApplicationFlag> {
	/**
	 * Creates an application flags bit field.
	 *
	 * @param bits The initial application flags.
	 */
	public constructor(bits?: BitFieldResolvable<ApplicationFlag>) {
		super(flags, bits);
	}
}
