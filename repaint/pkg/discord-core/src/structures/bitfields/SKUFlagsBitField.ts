import { SKUFlags } from "@discordjs/core";
import { BitField, createBitFieldFlags, type BitFieldResolvable } from "./BitField.js";

/**
 * A named SKU flag exposed by Discord.
 */
type Flag = keyof typeof SKUFlags;

/**
 * Resolves and inspects flags attached to a Discord SKU.
 */
export class SKUFlagsBitField extends BitField<Flag> {
	/**
	 * The bigint representation of Discord's SKU flags.
	 */
	public static readonly Flags = createBitFieldFlags<Flag>(SKUFlags);

	/**
	 * Constructs a new SKU flags bit field.
	 *
	 * @param bits The flags to include.
	 */
	public constructor(bits?: BitFieldResolvable<Flag>) {
		super(SKUFlagsBitField.Flags, bits);
	}
}
