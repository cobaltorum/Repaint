import { readDictionaries, type ReadableDictionary } from "./Dictionaries.js";
import {
	TRIGGER_DICTIONARY_FIELDS,
	getTriggerReferences,
	usesDictionaries,
	type DictionaryTrigger
} from "./Uses.js";

/**
 * A trigger with its dictionaries' entries filled in, the way the AutoMod service and the name
 * matcher read it: a Words trigger's `words`, a Regex trigger's `patterns`, and a Links trigger's
 * `domains`.
 */
export type FilledTrigger<Trigger> = Trigger & {
	/** The entries of a Words trigger's dictionaries. */
	readonly words?: readonly string[];

	/** The entries of a Regex trigger's dictionaries. */
	readonly patterns?: readonly string[];

	/** The entries of a Links trigger's dictionaries. */
	readonly domains?: readonly string[];
};

/**
 * A rule with its triggers filled in.
 */
export type FilledRule<Rule extends { readonly triggers: readonly unknown[] }> = Omit<
	Rule,
	"triggers"
> & {
	/** The triggers that can match, filled in. */
	readonly triggers: readonly FilledTrigger<Rule["triggers"][number]>[];
};

/**
 * Fills each rule's dictionaries in, so editing a list changes every rule that uses it. A trigger
 * whose lists hold nothing can never match, which the AutoMod service has no way to say, so it's
 * left out: a rule needing all its triggers goes with it, and so does a rule with none left. A
 * list of allowed links with any dictionary missing is left out too, since a shorter one would
 * block more.
 *
 * @param rules The rules to run.
 * @param dictionaries The server's dictionaries.
 * @returns The rules that can match, in order.
 */
export function fillRuleDictionaries<
	Rule extends {
		readonly match: "Any" | "All";
		readonly triggers: readonly (DictionaryTrigger & { readonly mode?: string })[];
	}
>(rules: readonly Rule[], dictionaries: readonly ReadableDictionary[]): FilledRule<Rule>[] {
	return rules.flatMap(rule => {
		const triggers = rule.triggers.flatMap(trigger => {
			if (!usesDictionaries(trigger)) return [trigger];

			const field = TRIGGER_DICTIONARY_FIELDS[trigger.type];
			const contents = readDictionaries(
				dictionaries,
				getTriggerReferences(trigger),
				field.type
			);
			const isShortAllowList = trigger.mode === "Allow" && contents.missing.length > 0;

			if (!contents.entries.length || isShortAllowList) return [];

			return [{ ...trigger, [field.entries]: contents.entries }];
		});

		const canMatch =
			rule.match === "All"
				? triggers.length === rule.triggers.length
				: triggers.length > 0;

		return canMatch ? [{ ...rule, triggers }] : [];
	});
}
