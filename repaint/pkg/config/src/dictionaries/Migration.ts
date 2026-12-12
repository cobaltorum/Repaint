import { MAX_DICTIONARY_ENTRIES, type DictionaryType } from "./Dictionaries.js";

type JsonObject = Record<string, unknown>;

/**
 * The inline list each kind of trigger held, and the dictionary references it holds now.
 */
interface TriggerListField {
	/** The inline list's key. */
	readonly inline: string;

	/** The dictionary references' key. */
	readonly references: string;

	/** What the list holds. */
	readonly type: DictionaryType;

	/** What a dictionary made from it is called after the rule's name. */
	readonly label: string;
}

/**
 * Where each kind of AutoMod trigger kept its list, by trigger type.
 */
const TRIGGER_LIST_FIELDS: Readonly<Record<string, TriggerListField>> = {
	Words: { inline: "words", references: "word_dictionaries", type: "Words", label: "words" },
	Regex: {
		inline: "patterns",
		references: "pattern_dictionaries",
		type: "Patterns",
		label: "patterns"
	},
	Links: {
		inline: "domains",
		references: "domain_dictionaries",
		type: "Domains",
		label: "domains"
	}
};

const MAX_ID_LENGTH = 64;
const MAX_NAME_LENGTH = 80;

/**
 * Collects the dictionaries made while moving a config's inline lists, keeping every ID and name
 * unique among them and the dictionaries the config already has.
 */
class CreatedDictionaries {
	/**
	 * The dictionaries made so far, in order.
	 */
	public readonly created: JsonObject[] = [];

	/**
	 * Every ID in use.
	 */
	private readonly _ids = new Set<string>();

	/**
	 * Every name in use, compared loosely.
	 */
	private readonly _names = new Set<string>();

	/**
	 * Starts from the config's existing dictionaries.
	 *
	 * @param existing The dictionaries already stored, of any shape.
	 */
	public constructor(existing: readonly unknown[]) {
		for (const dictionary of existing) {
			if (!isJsonObject(dictionary)) continue;

			if (typeof dictionary.id === "string") this._ids.add(dictionary.id.trim());
			if (typeof dictionary.name === "string")
				this._names.add(toComparableName(dictionary.name.trim()));
		}
	}

	/**
	 * Makes a dictionary from an inline list, under an ID and a name no other has.
	 *
	 * @param type What the list holds.
	 * @param idBase The ID to start from.
	 * @param nameBase The name to start from.
	 * @param entries The list.
	 * @returns The new dictionary's ID.
	 */
	public add(type: DictionaryType, idBase: string, nameBase: string, entries: string[]): string {
		const cleanId = idBase.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
		const id = CreatedDictionaries._makeUnique(
			suffix => `${cleanId.slice(0, MAX_ID_LENGTH - suffix.length)}${suffix}`,
			candidate => this._ids.has(candidate),
			"-"
		);
		const name = CreatedDictionaries._makeUnique(
			suffix => `${nameBase.slice(0, MAX_NAME_LENGTH - suffix.length).trim()}${suffix}`,
			candidate => this._names.has(toComparableName(candidate)),
			" "
		);

		this._ids.add(id);
		this._names.add(toComparableName(name));
		this.created.push({ type, id, name, entries });

		return id;
	}

	/**
	 * Adds the lowest number that makes a value unique, starting from none.
	 *
	 * @param make Builds the value with a suffix, which is empty at first.
	 * @param isTaken Whether a value is already used.
	 * @param separator What goes before the number.
	 * @returns The unique value.
	 */
	private static _makeUnique(
		make: (suffix: string) => string,
		isTaken: (value: string) => boolean,
		separator: string
	): string {
		let value = make("");

		for (let number = 2; isTaken(value); number++) value = make(`${separator}${number}`);

		return value;
	}
}

/**
 * Moves the lists older settings held inline into shared dictionaries, whenever a config is read.
 * A stored config that failed to parse would leave its server on default settings, so this never
 * throws and leaves what it doesn't recognize alone. It's deterministic, since a stored config is
 * read again for every save and the dashboard only saves over the revision it loaded.
 *
 * @param config The config as stored or sent, of any shape.
 * @returns The config with its lists moved, or the same value when there's nothing to move.
 */
export function migrateConfigDictionaries(config: unknown): unknown {
	if (!isJsonObject(config)) return config;

	const existing = config.dictionaries ?? [];
	if (!Array.isArray(existing)) return config;

	const dictionaries = new CreatedDictionaries(existing);
	const changes: JsonObject = {};

	const automod = moveAutomodLists(config.automod, dictionaries);
	if (automod !== config.automod) changes.automod = automod;

	const joinProtection = moveJoinProtectionList(config.join_protection, dictionaries);
	if (joinProtection !== config.join_protection) changes.join_protection = joinProtection;

	if (!Object.keys(changes).length) return config;

	const created = dictionaries.created;
	return {
		...config,
		...changes,
		...(created.length ? { dictionaries: [...existing, ...created] } : {})
	};
}

/**
 * Moves the lists of AutoMod's message rules and name rules.
 *
 * @param automod The AutoMod settings, of any shape.
 * @param dictionaries Where new dictionaries go.
 * @returns The settings with their lists moved, or the same value when nothing moved.
 */
function moveAutomodLists(automod: unknown, dictionaries: CreatedDictionaries): unknown {
	if (!isJsonObject(automod)) return automod;

	const changes: JsonObject = {};

	for (const [list, prefix] of [
		["rules", "automod"],
		["name_rules", "name-rule"]
	] as const) {
		const rules = automod[list];
		if (!Array.isArray(rules)) continue;

		const moved = rules.map((rule, index) =>
			moveRuleLists(rule, index, prefix, dictionaries)
		);
		if (moved.some((rule, index) => rule !== rules[index])) changes[list] = moved;
	}

	return Object.keys(changes).length ? { ...automod, ...changes } : automod;
}

/**
 * Moves one rule's trigger lists.
 *
 * @param rule The rule, of any shape.
 * @param ruleIndex Its position, which names it when it has no ID.
 * @param idPrefix What new dictionaries' IDs start with.
 * @param dictionaries Where new dictionaries go.
 * @returns The rule with its lists moved, or the same value when nothing moved.
 */
function moveRuleLists(
	rule: unknown,
	ruleIndex: number,
	idPrefix: string,
	dictionaries: CreatedDictionaries
): unknown {
	if (!isJsonObject(rule) || !Array.isArray(rule.triggers)) return rule;

	const ruleId = typeof rule.id === "string" ? rule.id.trim() : String(ruleIndex);
	const ruleName = typeof rule.name === "string" ? rule.name.trim() : ruleId;
	const original: unknown[] = rule.triggers;
	const triggers = original.map((trigger, triggerIndex) => {
		if (!isJsonObject(trigger) || typeof trigger.type !== "string") return trigger;

		const field = Object.hasOwn(TRIGGER_LIST_FIELDS, trigger.type)
			? TRIGGER_LIST_FIELDS[trigger.type]!
			: null;
		if (!field || field.references in trigger) return trigger;

		const list = trigger[field.inline];
		// An empty list was never valid, so it's left for the schema to refuse as before.
		if (!isMovableList(list) || !list.length) return trigger;

		const id = dictionaries.add(
			field.type,
			`${idPrefix}-${ruleId.slice(0, 48)}-${triggerIndex + 1}`,
			`${ruleName.slice(0, 60)} ${field.label}`,
			list
		);
		const { [field.inline]: _list, ...rest } = trigger;

		return { ...rest, [field.references]: [id] };
	});

	const isChanged = triggers.some((trigger, index) => trigger !== original[index]);
	return isChanged ? { ...rule, triggers } : rule;
}

/**
 * Moves join protection's blocked username patterns.
 *
 * @param settings The join protection settings, of any shape.
 * @param dictionaries Where a new dictionary goes.
 * @returns The settings with the list moved, or the same value when nothing moved.
 */
function moveJoinProtectionList(settings: unknown, dictionaries: CreatedDictionaries): unknown {
	if (!isJsonObject(settings)) return settings;

	const list = settings.blocked_username_patterns;
	if ("blocked_username_pattern_dictionaries" in settings || !isMovableList(list))
		return settings;

	const { blocked_username_patterns: _list, ...rest } = settings;

	// An empty list needs no dictionary.
	const references = list.length
		? [
				dictionaries.add(
					"Patterns",
					"join-protection-patterns",
					"Join protection patterns",
					list
				)
			]
		: [];

	return { ...rest, blocked_username_pattern_dictionaries: references };
}

/**
 * Checks whether a value is a plain object.
 *
 * @param value The value.
 * @returns Whether it is.
 */
function isJsonObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Checks whether a value is an inline list that can become a dictionary.
 *
 * @param value The value.
 * @returns Whether it is.
 */
function isMovableList(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length <= MAX_DICTIONARY_ENTRIES &&
		value.every(entry => typeof entry === "string")
	);
}

/**
 * Makes a name comparable with others, ignoring case and look-alike forms.
 *
 * @param name The name.
 * @returns Its comparable form.
 */
function toComparableName(name: string): string {
	return name.normalize("NFKC").toLowerCase();
}
