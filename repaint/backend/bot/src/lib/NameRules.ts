import { AutomodNameRule, DisguiseSettings, FilledRule } from "@repaint/config";
import { LiteralMatcher } from "@repaint/regex";
import {
	CompiledRegexSet,
	DisguiseOptions,
	DisguiseReading,
	compileRegexSet,
	disguiseReadings,
	readDisguisedEntry
} from "@repaint/utils";
import { PermissionFlagsBits } from "@discordjs/core";
import { Member } from "@repaint/discord-core";
import { DeepReadonly } from "@config/ConfigManager.js";
import { replaceName } from "@lib/Actions.js";
import { captureError } from "@lib/Utils.js";
import { AutomodManager } from "@lib/Automod.js";
import { GuildConfig } from "@config/GuildConfig.js";
import Nickname from "@root/commands/Nickname.js";
import { RiskManager } from "@lib/detection/managers/RiskManager.js";

/**
 * A name rule with its dictionaries filled in, as the guild's configuration holds it.
 */
type NameRule = FilledRule<DeepReadonly<AutomodNameRule>>;
type NameTrigger = NameRule["triggers"][number];
type RegexNameTrigger = Extract<NameTrigger, { type: "Regex" }>;
type WordNameTrigger = Extract<NameTrigger, { type: "Words" }>;

/**
 * One trigger compiled for checking names.
 */
interface CompiledNameTrigger {
	/**
	 * Finds what in a name matches the trigger.
	 *
	 * @param name The member's name.
	 * @returns The matched text, or null when the name doesn't match.
	 */
	find(name: string): string | null;
}

/**
 * Compiled triggers, kept for as long as the configuration that owns them.
 */
const compiled = new WeakMap<NameTrigger, CompiledNameTrigger>();

/**
 * Checks a name against a rule's triggers.
 *
 * @param rule The name rule.
 * @param name The member's name.
 * @returns The triggers that matched, or null when the rule doesn't match.
 */
export function matchName(rule: NameRule, name: string): { type: string; value: string }[] | null {
	const matches: { type: string; value: string }[] = [];

	for (const trigger of rule.triggers) {
		const value = compile(trigger).find(name);

		if (value !== null) matches.push({ type: trigger.type, value });
		else if (rule.match === "All") return null;
	}

	return matches.length ? matches : null;
}

/**
 * Checks whether a name matches any of a set of patterns, as written or through the disguises a
 * setting turned on. Readings where only whole words may match are left out, since a pattern has
 * no words to keep to.
 *
 * @param name The name.
 * @param patterns The compiled patterns.
 * @param settings The disguise switches.
 * @returns Whether it matches.
 */
export function matchesPatternThroughDisguises(
	name: string,
	patterns: CompiledRegexSet,
	settings: DisguiseSettings
): boolean {
	if (patterns.test(name)) return true;

	const readings = readDisguises(name, true, settings);
	return readings.some(reading => !reading.wholeWordsOnly && patterns.test(reading.text));
}

/**
 * Compiles a trigger once per configuration, matching names the way the automod service
 * matches messages.
 *
 * @param trigger The trigger to compile.
 * @returns The compiled trigger.
 */
function compile(trigger: NameTrigger): CompiledNameTrigger {
	const cached = compiled.get(trigger);
	if (cached) return cached;

	const result =
		trigger.type === "Regex" ? compileRegexTrigger(trigger) : compileWordTrigger(trigger);

	compiled.set(trigger, result);
	return result;
}

/**
 * Compiles a regex trigger. Readings where only whole words may match are left out, since a
 * pattern has no words to keep to.
 *
 * @param trigger The trigger.
 * @returns The compiled trigger.
 */
function compileRegexTrigger(trigger: RegexNameTrigger): CompiledNameTrigger {
	const patterns: CompiledRegexSet = compileRegexSet(trigger.patterns ?? [], {
		caseInsensitive: !trigger.case_sensitive
	});

	return {
		find: name => {
			const content = trigger.normalize ? name.normalize("NFKC") : name;
			const readings = readDisguises(content, trigger.case_sensitive, trigger);
			const texts = [
				content,
				...readings
					.filter(reading => !reading.wholeWordsOnly)
					.map(reading => reading.text)
			];

			for (const text of texts) {
				const match = patterns.find(text);
				if (match) return match.value;
			}

			return null;
		}
	};
}

/**
 * Compiles a word trigger. Configured words are read only for look-alikes and hidden characters,
 * so an entry like `r34` keeps its meaning.
 *
 * @param trigger The trigger.
 * @returns The compiled trigger.
 */
function compileWordTrigger(trigger: WordNameTrigger): CompiledNameTrigger {
	const prepare = (value: string) =>
		normalizeText(value, trigger.case_sensitive, trigger.normalize);
	const isEntryReread = trigger.confusables || trigger.hidden_characters;
	const words = [
		...new Set(
			(trigger.words ?? []).flatMap(word => {
				const written = prepare(word);
				if (!isEntryReread) return [written];

				const reread = readDisguisedEntry(
					written,
					trigger.case_sensitive,
					toDisguiseOptions(trigger)
				);
				return [written, reread];
			})
		)
	];

	if (trigger.match === "Exact") {
		const exact = new Set(words);

		return {
			find: name => {
				const content = prepare(name);
				const readings = readDisguises(content, trigger.case_sensitive, trigger);
				const texts = [content, ...readings.map(reading => reading.text)];

				return texts.find(text => exact.has(text)) ?? null;
			}
		};
	}

	const matcher = new LiteralMatcher(words);
	const isWholeWord = trigger.match === "WholeWord";

	return {
		find: name => {
			const content = prepare(name);
			const written = isWholeWord ? matcher.findWholeWord(content) : matcher.find(content);
			if (written) return written.value;

			for (const reading of readDisguises(content, trigger.case_sensitive, trigger)) {
				// Removing punctuation runs words together, so only whole words match there.
				const match =
					isWholeWord || reading.wholeWordsOnly
						? matcher.findWholeWord(reading.text)
						: matcher.find(reading.text);

				if (match) return match.value;
			}

			return null;
		}
	};
}

/**
 * Gets a name's other readings through the disguises a trigger turned on.
 *
 * @param content The name, already prepared for comparison.
 * @param caseSensitive Whether letter casing is kept.
 * @param settings The trigger's disguise switches.
 * @returns The readings, or none when every switch is off.
 */
function readDisguises(
	content: string,
	caseSensitive: boolean,
	settings: DisguiseSettings
): DisguiseReading[] {
	const isAnyOn =
		settings.confusables ||
		settings.hidden_characters ||
		settings.leetspeak ||
		settings.spaced_letters;

	return isAnyOn ? disguiseReadings(content, caseSensitive, toDisguiseOptions(settings)) : [];
}

/**
 * Converts a trigger's disguise switches to the options the matching engine takes.
 *
 * @param settings The switches.
 * @returns The engine's options.
 */
function toDisguiseOptions(settings: DisguiseSettings): DisguiseOptions {
	return {
		confusables: settings.confusables,
		hiddenCharacters: settings.hidden_characters,
		leetspeak: settings.leetspeak,
		spacedLetters: settings.spaced_letters
	};
}

/**
 * Prepares text for comparison the way the automod service does.
 *
 * @param value The text.
 * @param caseSensitive Whether letter casing is kept.
 * @param normalize Whether the text is normalized with Unicode NFKC.
 * @returns The prepared text.
 */
function normalizeText(value: string, caseSensitive: boolean, normalize: boolean): string {
	const normalized = normalize ? value.normalize("NFKC") : value;
	return caseSensitive ? normalized : normalized.toLowerCase();
}

/**
 * The symbols at the start of a name that sort it above other members.
 */
const HOISTING_PREFIX = /^[^\p{L}\p{N}]+/u;

/**
 * A neutral nickname Repaint gave, which is never checked again so a blocked word like "user"
 * cannot cause an endless rename.
 */
const CLEAN_NICKNAME = /^User [A-Z0-9]{8}$/;

/**
 * Discord's longest nickname.
 */
const MAX_NICKNAME_LENGTH = 32;

/**
 * How long a rule remembers the name it acted on, so a member whose name was already handled
 * isn't punished again when an unrelated change to them arrives.
 */
const HANDLED_NAME_RETENTION_MS = 10 * 60 * 1_000;

/**
 * The most handled names remembered at once.
 */
const MAX_HANDLED_NAMES = 10_000;

type ConfiguredNameRule = DeepReadonly<AutomodNameRule>;

/**
 * Checks member names against a server's name rules, then removes leading symbols.
 */
export class NameRuleManager {
	/**
	 * When each rule last acted on a member's name, keyed by guild, rule, member, and name.
	 */
	private static readonly _handled = new Map<string, number>();

	/**
	 * Checks a member's name when they join or change it.
	 *
	 * @param member The member whose name is checked.
	 * @param config The member's guild configuration.
	 * @returns A promise that resolves once every matching rule has run.
	 */
	public static async check(member: Member, config: GuildConfig): Promise<void> {
		const automod = config.data.automod;
		if (!automod.enabled) return;
		if (!automod.dehoist_names && !automod.name_rules.some(rule => rule.enabled)) return;
		if (member.user.bot) return;

		const name = member.displayName;
		if (CLEAN_NICKNAME.test(name)) return;

		let current: Member | null = member;
		// Name rules past the tier's limit stay saved but paused, like message rules.
		const rules = config.automod.nameRules
			.filter(rule => rule.enabled)
			.toSorted((left, right) => right.priority - left.priority);

		for (const rule of rules) {
			if (!NameRuleManager._applies(rule, member)) continue;

			const matches = matchName(rule, name);
			if (!matches) continue;
			if (!NameRuleManager._claim(member, rule, name)) continue;

			// A risk signal too, where the server asks for it. The rule doesn't wait for it.
			RiskManager.nameRuleMatched(member, rule.name);

			current = await AutomodManager.processName({
				member: current,
				rule,
				name,
				matches,
				config
			});
			if (!current || rule.stop_processing) return;
		}

		if (!current || current.displayName !== name) return;
		await NameRuleManager._dehoist(current, config);
	}

	/**
	 * Removes symbols from the start of a member's name.
	 *
	 * @param member The member whose name is checked.
	 * @param config The member's guild configuration.
	 */
	private static async _dehoist(member: Member, config: GuildConfig): Promise<void> {
		const automod = config.data.automod;
		if (!automod.dehoist_names) return;
		if (member.roles.some(roleId => automod.dehoist_exempt_roles.includes(roleId))) return;

		const name = member.displayName;
		const dehoisted = name.replace(HOISTING_PREFIX, "");
		if (dehoisted === name) return;

		try {
			await replaceName({
				member,
				config,
				nickname: dehoisted
					? dehoisted.slice(0, MAX_NICKNAME_LENGTH)
					: Nickname.censoredNickname(),
				reason: "The name started with symbols.",
				auditLogReason: "Removed leading symbols from the name"
			});
		} catch (error) {
			captureError(error, "Could not remove leading symbols from a member name.", {
				guildId: member.guildId,
				targetId: member.id
			});
		}
	}

	/**
	 * Checks whether a rule applies to a member.
	 *
	 * @param rule The name rule.
	 * @param member The member whose name is checked.
	 * @returns Whether the member is within the rule's scope.
	 */
	private static _applies(rule: ConfiguredNameRule, member: Member): boolean {
		const { scope } = rule;

		if (
			!rule.affects_administrators &&
			member.permissions.has(PermissionFlagsBits.Administrator)
		)
			return false;
		if (scope.include_users.length && !scope.include_users.includes(member.id)) return false;
		if (scope.exclude_users.includes(member.id)) return false;
		if (
			scope.include_roles.length &&
			!member.roles.some(role => scope.include_roles.includes(role))
		)
			return false;

		return !member.roles.some(role => scope.exclude_roles.includes(role));
	}

	/**
	 * Records that a rule acted on a name, unless it already did recently.
	 *
	 * @param member The member whose name matched.
	 * @param rule The matching rule.
	 * @param name The matched name.
	 * @returns Whether the rule should act on the name.
	 */
	private static _claim(member: Member, rule: ConfiguredNameRule, name: string): boolean {
		const key = `${member.guildId}:${rule.id}:${member.id}:${name}`;
		const now = Date.now();
		if (now < (NameRuleManager._handled.get(key) ?? 0)) return false;

		NameRuleManager._handled.delete(key);
		NameRuleManager._handled.set(key, now + HANDLED_NAME_RETENTION_MS);
		if (NameRuleManager._handled.size > MAX_HANDLED_NAMES)
			NameRuleManager._handled.delete(NameRuleManager._handled.keys().next().value!);

		return true;
	}
}
