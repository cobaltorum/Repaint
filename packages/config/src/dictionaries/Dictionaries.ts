import { z } from "zod";

/**
 * The most dictionaries a config can hold at all. It's far above what a server needs, and above
 * what moving older inline lists into dictionaries can make, since a config that fails to parse
 * leaves its server on default settings.
 */
export const MAX_DICTIONARIES = 500;

/**
 * The most entries one dictionary can hold, above the largest list any setting held inline.
 */
export const MAX_DICTIONARY_ENTRIES = 5_000;

/**
 * The most dictionaries one setting can use.
 */
export const MAX_DICTIONARY_REFERENCES = 25;

/**
 * Identifies a dictionary.
 */
export const DictionaryIdSchema = z
	.string()
	.trim()
	.regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "Use up to 64 lowercase letters, digits, _ or -.");

/**
 * The dictionaries a setting uses, by ID.
 */
export const DictionaryReferencesSchema = z
	.array(DictionaryIdSchema)
	.max(MAX_DICTIONARY_REFERENCES)
	.refine(ids => new Set(ids).size === ids.length, "Choose each dictionary once.");

/**
 * What every dictionary has, whatever it holds.
 */
const DictionaryBaseShape = {
	/** A stable identifier, which settings that use the dictionary refer to. */
	id: DictionaryIdSchema,

	/** The name admins see. */
	name: z.string().trim().min(1).max(80)
};

/**
 * One of a server's lists. A dictionary only holds entries: it has no switch, action, or matching
 * option, so what's done with it is up to whatever uses it.
 */
export const DictionarySchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("Words"),
		...DictionaryBaseShape,

		/** Words or phrases. */
		entries: z
			.array(z.string().trim().min(1).max(256))
			.max(MAX_DICTIONARY_ENTRIES)
			.default([])
	}),
	z.object({
		type: z.literal("Patterns"),
		...DictionaryBaseShape,

		/** Regular expressions. A space can be part of one, so none is trimmed. */
		entries: z.array(z.string().min(1).max(260)).max(MAX_DICTIONARY_ENTRIES).default([])
	}),
	z.object({
		type: z.literal("Domains"),
		...DictionaryBaseShape,

		/** Domain names. */
		entries: z
			.array(z.string().trim().toLowerCase().min(1).max(253))
			.max(MAX_DICTIONARY_ENTRIES)
			.default([])
	})
]);

/**
 * A server's dictionaries. Parsing only checks each one's own shape: everything that needs the
 * whole config, such as references to dictionaries, is checked when a config is saved, so a
 * stored config never fails to load over it.
 */
export const DictionariesSchema = z
	.array(DictionarySchema)
	.max(MAX_DICTIONARIES)
	.refine(
		dictionaries =>
			new Set(dictionaries.map(dictionary => dictionary.id)).size === dictionaries.length,
		"Give every dictionary its own ID."
	)
	.default([]);

/**
 * One of a server's lists.
 */
export type Dictionary = z.output<typeof DictionarySchema>;

/**
 * What a dictionary holds.
 */
export type DictionaryType = Dictionary["type"];

/**
 * A dictionary as it's passed around once loaded.
 */
export interface ReadableDictionary {
	/** Its ID. */
	readonly id: string;

	/** Its name. */
	readonly name: string;

	/** What it holds. */
	readonly type: DictionaryType;

	/** Its entries. */
	readonly entries: readonly string[];
}

/**
 * What the dictionaries a setting uses hold.
 */
export interface DictionaryContents {
	/** Their entries, in order, each listed once. */
	readonly entries: string[];

	/** References with no dictionary of the right type. */
	readonly missing: string[];
}

/**
 * Reads the dictionaries a setting uses.
 *
 * @param dictionaries The server's dictionaries.
 * @param ids The ones the setting refers to.
 * @param type What the setting needs them to hold.
 * @returns Their entries, and the references that lead nowhere.
 */
export function readDictionaries(
	dictionaries: readonly ReadableDictionary[],
	ids: readonly string[],
	type: DictionaryType
): DictionaryContents {
	const found = new Set<string>();
	const missing: string[] = [];

	for (const id of ids) {
		const dictionary = dictionaries.find(
			candidate => candidate.id === id && candidate.type === type
		);

		if (!dictionary) missing.push(id);
		else for (const entry of dictionary.entries) found.add(entry);
	}

	return { entries: [...found], missing };
}

/**
 * One place a setting uses dictionaries.
 */
export interface DictionaryUse {
	/** The setting's path in the config. */
	readonly path: readonly (string | number)[];

	/** What uses them, as an admin would name it, such as `AutoMod rule "Links"`. */
	readonly user: string;

	/** What the setting needs them to hold. */
	readonly type: DictionaryType;

	/** The dictionaries it uses. */
	readonly ids: readonly string[];
}

/**
 * Something wrong with a config's dictionaries or their use, found when it's saved.
 */
export interface DictionaryIssue {
	/** Where it is in the config. */
	readonly path: readonly (string | number)[];

	/** What's wrong, worded for an admin. */
	readonly message: string;
}
