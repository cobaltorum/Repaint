import { z } from "zod";

/**
 * The disguises a text check can read through, each its own switch and each off to start.
 * Turning one on only adds ways to match: text is always matched as written too, and configured
 * words are never read as leetspeak or joined together.
 */
export const DisguiseSwitches = {
	/**
	 * Whether letters from other alphabets, and styled or full-width ones, are read as the letters
	 * they imitate. Text written wholly in another alphabet is left as it is.
	 */
	confusables: z.boolean().default(false),

	/**
	 * Whether invisible characters, and marks stacked over letters, are read past.
	 */
	hidden_characters: z.boolean().default(false),

	/**
	 * Whether digits and symbols are read as the letters they stand in for, in words that have a
	 * letter. They're read as lowercase letters, which matters only where casing does.
	 */
	leetspeak: z.boolean().default(false),

	/**
	 * Whether single letters in a row are read as one word, as are letters split by punctuation.
	 * Only whole words match letters split by punctuation, so expressions don't see those.
	 */
	spaced_letters: z.boolean().default(false)
};

/**
 * A text check's disguise switches.
 */
export type DisguiseSettings = { readonly [Key in keyof typeof DisguiseSwitches]: boolean };
