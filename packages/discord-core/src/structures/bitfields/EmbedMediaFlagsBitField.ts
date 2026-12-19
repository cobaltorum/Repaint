import { EmbedMediaFlags } from "@discordjs/core";

import { BitField, createBitFieldFlags, type BitFieldResolvable } from "./BitField.js";

/**
 * A Discord embed media flag name.
 */
type EmbedMediaFlag = keyof typeof EmbedMediaFlags;

/**
 * Bit masks for Discord embed media flags.
 */
const flags = createBitFieldFlags<EmbedMediaFlag>(EmbedMediaFlags);

/**
 * A bit field for Discord embed media flags.
 */
export class EmbedMediaFlagsBitField extends BitField<EmbedMediaFlag> {
	/**
	 * Creates an embed media flags bit field.
	 *
	 * @param bits The initial embed media flags.
	 */
	public constructor(bits?: BitFieldResolvable<EmbedMediaFlag>) {
		super(flags, bits);
	}
}
