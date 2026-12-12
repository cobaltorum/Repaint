import { ActivityFlags } from "@discordjs/core";
import { BitField, createBitFieldFlags, type BitFieldResolvable } from "./BitField.js";

/**
 * A named activity flag exposed by Discord.
 */
type ActivityFlag = keyof typeof ActivityFlags;

/**
 * Resolves and inspects flags attached to a Discord presence activity.
 */
export class ActivityFlagsBitField extends BitField<ActivityFlag> {
	/**
	 * The bigint representation of Discord's activity flags.
	 */
	public static readonly Flags = createBitFieldFlags<ActivityFlag>(ActivityFlags);

	/**
	 * Constructs a new activity flags bit field.
	 *
	 * @param bits The activity flags to include.
	 */
	public constructor(bits?: BitFieldResolvable<ActivityFlag>) {
		super(ActivityFlagsBitField.Flags, bits);
	}
}
