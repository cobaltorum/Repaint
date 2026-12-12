import { AttachmentFlags } from "@discordjs/core";

import { BitField, createBitFieldFlags, type BitFieldResolvable } from "./BitField.js";

/**
 * A Discord attachment flag name.
 */
type AttachmentFlag = keyof typeof AttachmentFlags;

/**
 * Bit masks for Discord attachment flags.
 */
const flags = createBitFieldFlags<AttachmentFlag>(AttachmentFlags);

/**
 * A bit field for Discord attachment flags.
 */
export class AttachmentFlagsBitField extends BitField<AttachmentFlag> {
	/**
	 * Creates an attachment flags bit field.
	 *
	 * @param bits The initial attachment flags.
	 */
	public constructor(bits?: BitFieldResolvable<AttachmentFlag>) {
		super(flags, bits);
	}
}
