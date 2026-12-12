import type { RawGuildConfig } from "../Schema.js";
import type { DictionaryType, DictionaryUse } from "./Dictionaries.js";

/**
 * Where each kind of trigger keeps its dictionary references, what they must hold, and the key the
 * AutoMod service reads their filled-in entries from.
 */
export const TRIGGER_DICTIONARY_FIELDS = {
	Words: { references: "word_dictionaries", type: "Words", entries: "words" },
	Regex: { references: "pattern_dictionaries", type: "Patterns", entries: "patterns" },
	Links: { references: "domain_dictionaries", type: "Domains", entries: "domains" }
} as const satisfies Readonly<
	Record<string, { references: string; type: DictionaryType; entries: string }>
>;

/**
 * A kind of trigger that uses dictionaries.
 */
export type ListTriggerType = keyof typeof TRIGGER_DICTIONARY_FIELDS;

/**
 * Checks whether a trigger uses dictionaries.
 *
 * @param trigger The trigger.
 * @returns Whether it's a Words, Regex, or Links trigger.
 */
export function usesDictionaries<Trigger extends { readonly type: string }>(
	trigger: Trigger
): trigger is Trigger & { readonly type: ListTriggerType } {
	return Object.hasOwn(TRIGGER_DICTIONARY_FIELDS, trigger.type);
}

/**
 * A trigger as dictionary references are read from it, loaded or not.
 */
export interface DictionaryTrigger {
	/** The kind of trigger. */
	readonly type: string;

	/** A Words trigger's dictionaries. */
	readonly word_dictionaries?: readonly string[];

	/** A Regex trigger's dictionaries. */
	readonly pattern_dictionaries?: readonly string[];

	/** A Links trigger's dictionaries. */
	readonly domain_dictionaries?: readonly string[];
}

/**
 * Reads the dictionaries a trigger refers to.
 *
 * @param trigger The trigger.
 * @returns The dictionary IDs, or none for a trigger that uses no dictionaries.
 */
export function getTriggerReferences(trigger: DictionaryTrigger): readonly string[] {
	switch (trigger.type) {
		case "Words":
			return trigger.word_dictionaries ?? [];
		case "Regex":
			return trigger.pattern_dictionaries ?? [];
		case "Links":
			return trigger.domain_dictionaries ?? [];
		default:
			return [];
	}
}

/**
 * Lists every place a config uses dictionaries. A setting that starts using them is added here,
 * so saving checks it and an admin can be told what uses a list.
 *
 * @param config The config.
 * @returns The uses, in the order the settings are listed.
 */
export function getDictionaryUses(config: RawGuildConfig): DictionaryUse[] {
	const uses: DictionaryUse[] = [];

	for (const [list, label] of [
		["rules", "AutoMod rule"],
		["name_rules", "Name rule"]
	] as const) {
		for (const [ruleIndex, rule] of config.automod[list].entries()) {
			for (const [triggerIndex, trigger] of rule.triggers.entries()) {
				if (!usesDictionaries(trigger)) continue;

				const field = TRIGGER_DICTIONARY_FIELDS[trigger.type];
				uses.push({
					path: [
						"automod",
						list,
						ruleIndex,
						"triggers",
						triggerIndex,
						field.references
					],
					user: `${label} "${rule.name}"`,
					type: field.type,
					ids: getTriggerReferences(trigger)
				});
			}
		}
	}

	uses.push({
		path: ["join_protection", "blocked_username_pattern_dictionaries"],
		user: "Join protection",
		type: "Patterns",
		ids: config.join_protection.blocked_username_pattern_dictionaries
	});

	const bypass = config.detection.content_analysis.filter_bypass;
	const bypassPath = ["detection", "content_analysis", "filter_bypass"];

	uses.push(
		{
			path: [...bypassPath, "word_dictionaries"],
			user: "Filter bypass",
			type: "Words",
			ids: bypass.word_dictionaries
		},
		{
			path: [...bypassPath, "pattern_dictionaries"],
			user: "Filter bypass",
			type: "Patterns",
			ids: bypass.pattern_dictionaries
		}
	);

	return uses;
}
