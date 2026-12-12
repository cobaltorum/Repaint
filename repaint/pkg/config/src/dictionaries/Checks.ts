import { validateAutomodRegex, validateRegex } from "@repaint/utils";

import type { RawGuildConfig } from "../Schema.js";
import {
	readDictionaries,
	type DictionaryIssue,
	type DictionaryType,
	type ReadableDictionary
} from "./Dictionaries.js";
import {
	TRIGGER_DICTIONARY_FIELDS,
	getDictionaryUses,
	getTriggerReferences,
	usesDictionaries
} from "./Uses.js";

/**
 * The most entries one trigger can match, by what it matches.
 */
const MAX_TRIGGER_ENTRIES: Readonly<Record<DictionaryType, number>> = {
	Words: 1_000,
	Patterns: 10,
	Domains: 1_000
};

/**
 * The most words, and their characters, all of AutoMod's rules can match together.
 */
const MAX_WORD_COUNT = 5_000;
const MAX_WORD_SOURCE_LENGTH = 64_000;

/**
 * The same for regular expressions, whose compiled size is limited too.
 */
const MAX_REGEX_COUNT = 40;
const MAX_REGEX_SOURCE_LENGTH = 15_600;
const MAX_REGEX_MEMORY = 512 * 1024;

/**
 * The most patterns join protection can match.
 */
const MAX_JOIN_PATTERNS = 10;

/**
 * What each kind of dictionary holds, worded for an admin.
 */
const HELD_ENTRIES: Readonly<Record<DictionaryType, string>> = {
	Words: "words",
	Patterns: "patterns",
	Domains: "domains"
};

/**
 * Finds what's wrong with a config's dictionaries and the settings that use them. It's checked
 * when a config is saved, as tier limits are, so a stored config never fails to load over it.
 *
 * @param config The config being saved.
 * @returns The problems, in the order the settings are listed.
 */
export function findDictionaryIssues(config: RawGuildConfig): DictionaryIssue[] {
	return [
		...findContentIssues(config.dictionaries),
		...findReferenceIssues(config),
		...findAutomodIssues(config),
		...findJoinProtectionIssues(config)
	];
}

/**
 * Checks dictionaries on their own: that each has its own name, and that every pattern is a
 * regular expression. Each setting that uses patterns also checks its own limits.
 *
 * @param dictionaries The server's dictionaries.
 * @returns The problems.
 */
function findContentIssues(dictionaries: readonly ReadableDictionary[]): DictionaryIssue[] {
	const issues: DictionaryIssue[] = [];
	const names = new Set<string>();

	for (const [index, dictionary] of dictionaries.entries()) {
		const name = dictionary.name.normalize("NFKC").toLowerCase();

		if (names.has(name))
			issues.push({
				path: ["dictionaries", index, "name"],
				message: `Two dictionaries are named "${dictionary.name}". Give each its own name.`
			});

		names.add(name);
		if (dictionary.type !== "Patterns") continue;

		for (const [entryIndex, pattern] of dictionary.entries.entries()) {
			try {
				validateRegex(pattern);
			} catch {
				issues.push({
					path: ["dictionaries", index, "entries", entryIndex],
					message: `Dictionary "${dictionary.name}" holds a pattern that isn't a valid regular expression.`
				});
			}
		}
	}

	return issues;
}

/**
 * Checks that every setting refers only to dictionaries that exist and hold what it needs.
 *
 * @param config The config.
 * @returns The problems.
 */
function findReferenceIssues(config: RawGuildConfig): DictionaryIssue[] {
	const issues: DictionaryIssue[] = [];

	for (const use of getDictionaryUses(config)) {
		const { missing } = readDictionaries(config.dictionaries, use.ids, use.type);

		for (const id of missing) {
			const other = config.dictionaries.find(dictionary => dictionary.id === id);
			const message = other
				? `${use.user} needs ${HELD_ENTRIES[use.type]}, but "${other.name}" holds ${HELD_ENTRIES[other.type]}.`
				: `${use.user} uses a dictionary that doesn't exist. Choose another, or add it back.`;

			issues.push({ path: use.path, message });
		}
	}

	return issues;
}

/**
 * Checks the lists AutoMod's rules and name rules use against AutoMod's limits. A list used
 * twice counts twice, since the AutoMod service holds it twice.
 *
 * @param config The config.
 * @returns The problems.
 */
function findAutomodIssues(config: RawGuildConfig): DictionaryIssue[] {
	const issues: DictionaryIssue[] = [];
	const validated = new Set<string>();
	const totals = { words: 0, wordLength: 0, patterns: 0, patternLength: 0, memory: 0 };

	for (const [list, label] of [
		["rules", "AutoMod rule"],
		["name_rules", "Name rule"]
	] as const) {
		for (const [ruleIndex, rule] of config.automod[list].entries()) {
			for (const [triggerIndex, trigger] of rule.triggers.entries()) {
				if (!usesDictionaries(trigger)) continue;

				const field = TRIGGER_DICTIONARY_FIELDS[trigger.type];
				const references = getTriggerReferences(trigger);
				const { entries, missing } = readDictionaries(
					config.dictionaries,
					references,
					field.type
				);
				const length = entries.reduce((total, entry) => total + entry.length, 0);
				const report = (message: string) =>
					issues.push({
						path: [
							"automod",
							list,
							ruleIndex,
							"triggers",
							triggerIndex,
							field.references
						],
						message: `${label} "${rule.name}": ${message}`
					});

				// Such a trigger would never match, quietly turning its rule off. A missing
				// dictionary is reported on its own.
				if (!entries.length && !missing.length)
					report(
						"a trigger's dictionaries are empty. Add entries, or choose another."
					);

				if (entries.length > MAX_TRIGGER_ENTRIES[field.type])
					report(
						`a trigger can match at most ${MAX_TRIGGER_ENTRIES[field.type]} ${HELD_ENTRIES[field.type]}.`
					);

				if (trigger.type === "Words") {
					totals.words += entries.length;
					totals.wordLength += length;
				}

				if (trigger.type !== "Regex") continue;

				totals.patterns += entries.length;
				totals.patternLength += length;

				for (const pattern of entries) {
					const key = `${Number(trigger.case_sensitive)}:${pattern}`;
					if (validated.has(key)) continue;

					validated.add(key);

					try {
						totals.memory += validateAutomodRegex(pattern, {
							caseInsensitive: !trigger.case_sensitive
						});
					} catch (error) {
						report(
							error instanceof Error
								? error.message
								: "Invalid regular expression."
						);
					}
				}
			}
		}
	}

	const reportTotal = (message: string) => issues.push({ path: ["automod", "rules"], message });

	if (totals.words > MAX_WORD_COUNT || totals.wordLength > MAX_WORD_SOURCE_LENGTH)
		reportTotal(
			`AutoMod's rules can match at most ${MAX_WORD_COUNT} words, ${MAX_WORD_SOURCE_LENGTH} characters in all.`
		);

	if (totals.patterns > MAX_REGEX_COUNT || totals.patternLength > MAX_REGEX_SOURCE_LENGTH)
		reportTotal(
			`AutoMod's rules can match at most ${MAX_REGEX_COUNT} patterns, ${MAX_REGEX_SOURCE_LENGTH} characters in all.`
		);

	if (totals.memory > MAX_REGEX_MEMORY)
		reportTotal("AutoMod's patterns need too much memory together. Simplify or remove some.");

	return issues;
}

/**
 * Checks the patterns join protection uses against its own limits.
 *
 * @param config The config.
 * @returns The problems.
 */
function findJoinProtectionIssues(config: RawGuildConfig): DictionaryIssue[] {
	const path = ["join_protection", "blocked_username_pattern_dictionaries"];
	const { entries } = readDictionaries(
		config.dictionaries,
		config.join_protection.blocked_username_pattern_dictionaries,
		"Patterns"
	);

	if (entries.length > MAX_JOIN_PATTERNS)
		return [
			{ path, message: `Join protection can match at most ${MAX_JOIN_PATTERNS} patterns.` }
		];

	for (const pattern of entries) {
		try {
			validateRegex(pattern, { caseInsensitive: true });
		} catch {
			return [
				{
					path,
					message: "Join protection uses a pattern that isn't a valid regular expression."
				}
			];
		}
	}

	return [];
}
