import { PermissionFlagsBits } from "@discordjs/core";
import { AutomodError, AutomodRules } from "@repaint/automod-rs";
import {
	AutomodAction,
	AutomodConfig,
	AutomodNameAction,
	AutomodRule,
	AutomodNameRule,
	FilledRule,
	ReadableDictionary,
	fillRuleDictionaries
} from "@repaint/config";
import { GuildMessage } from "@repaint/discord-core";
import { automod } from "@root/Runtime.js";

/**
 * Recursively marks validated automod configuration as immutable.
 */
type DeepReadonly<Value> = Value extends readonly (infer Item)[]
	? readonly DeepReadonly<Item>[]
	: Value extends object
		? { readonly [Key in keyof Value]: DeepReadonly<Value[Key]> }
		: Value;

/**
 * An automod action as held by an immutable guild configuration snapshot.
 */
export type ConfiguredAutomodAction = DeepReadonly<AutomodAction | AutomodNameAction>;

/**
 * One trigger that matched a guild message.
 */
export interface AutomodTriggerMatch {
	/**
	 * The configured trigger type.
	 */
	readonly type: string;

	/**
	 * A short description of what matched.
	 */
	readonly value: string;
}

/**
 * One automod rule that matched a guild message.
 */
export interface AutomodRuleMatch {
	/**
	 * The stable rule identifier.
	 */
	readonly ruleId: string;

	/**
	 * The dashboard-facing rule name.
	 */
	readonly ruleName: string;

	/**
	 * The original message.
	 */
	readonly message: GuildMessage;

	/**
	 * The triggers that matched.
	 */
	readonly triggers: readonly AutomodTriggerMatch[];

	/**
	 * The ordered actions configured for the rule.
	 */
	readonly actions: readonly ConfiguredAutomodAction[];

	/**
	 * Whether later rules should be skipped after this match.
	 */
	readonly stopProcessing: boolean;
}

/**
 * Confirmed matches and rules that encountered a bounded inspection failure.
 */
export interface AutomodInspectionResult {
	/**
	 * Rules whose conditions were conclusively satisfied.
	 */
	readonly matches: readonly AutomodRuleMatch[];

	/**
	 * Stable rule identifiers with at least one incomplete trigger evaluation.
	 */
	readonly limitedRuleIds: readonly string[];
}

export default class GuildAutomod {
	/**
	 * The rules the engine runs, with their dictionaries filled in, in the order it reports
	 * matches by.
	 */
	private readonly _rules: readonly FilledRule<DeepReadonly<AutomodRule>>[];

	/**
	 * The name rules the tier runs, with their dictionaries filled in, in their saved order.
	 */
	public readonly nameRules: readonly FilledRule<DeepReadonly<AutomodNameRule>>[];

	/**
	 * The serialized configuration the engine compiles.
	 */
	private readonly _config: string;

	/**
	 * Whether this configuration enables automod inspection with at least one enabled rule.
	 */
	private readonly _enabled: boolean;

	/**
	 * The compiled rules, from the first message that needs them.
	 */
	private _compiled: Promise<AutomodRules> | null = null;

	/**
	 * Prepares a guild automod configuration.
	 *
	 * @param config The validated automod configuration.
	 * @param dictionaries The guild's dictionaries, which rules take their lists from.
	 * @param limits How many rules and name rules the guild's tier runs. Rules past them are
	 * paused.
	 */
	public constructor(
		config: DeepReadonly<AutomodConfig>,
		dictionaries: readonly ReadableDictionary[],
		limits: { readonly rules: number; readonly nameRules: number }
	) {
		// Filling drops rules that can never match, so the engine is only given ones that can.
		this._rules = fillRuleDictionaries(
			GuildAutomod.activeRules(config.rules, limits.rules),
			dictionaries
		);
		this.nameRules = fillRuleDictionaries(
			GuildAutomod.activeRules(config.name_rules, limits.nameRules),
			dictionaries
		);
		// The engine only runs enabled rules, so without any there's nothing to ask it.
		this._enabled = config.enabled && this._rules.some(rule => rule.enabled);
		this._config = JSON.stringify({ enabled: config.enabled, rules: this._rules });
	}

	/**
	 * Picks the rules a tier runs: the highest-priority ones up to the limit, in their original
	 * order. The rest stay saved but paused, so a downgrade never deletes them.
	 *
	 * @param rules Every saved rule.
	 * @param limit How many rules may run.
	 * @returns The rules that run.
	 */
	public static activeRules<Rule extends { readonly priority: number }>(
		rules: readonly Rule[],
		limit: number
	): readonly Rule[] {
		if (rules.length <= limit) return rules;

		const kept = new Set(
			rules
				.map((rule, index) => ({ rule, index }))
				.sort((left, right) => right.rule.priority - left.rule.priority)
				.slice(0, limit)
				.map(entry => entry.index)
		);

		return rules.filter((_, index) => kept.has(index));
	}

	/**
	 * Inspects a message with the compiled rules.
	 *
	 * @param message The new guild message to inspect.
	 * @param isEdit Whether stateful spam triggers must be skipped.
	 * @returns Every rule allowed to execute for the message.
	 */
	public async inspect(message: GuildMessage, isEdit = false): Promise<AutomodInspectionResult> {
		if (!this._enabled) return { matches: [], limitedRuleIds: [] };

		const compiled = await this._compile();
		const channel = message.channel;
		const parentChannelId =
			channel && "parentId" in channel ? (channel.parentId ?? undefined) : undefined;

		// A forward belongs to its sender, but its visible content is stored in snapshots.
		// Keep one inspection so forwarding never increments spam windows more than once.
		if (message.messageSnapshots.length) {
			const snapshots = message.messageSnapshots;

			message = Object.assign(Object.create(message) as GuildMessage, {
				content: [message.content, ...snapshots.map(snapshot => snapshot.content)]
					.filter(Boolean)
					.join("\n"),
				attachments: [
					...message.attachments,
					...snapshots.flatMap(snapshot => snapshot.attachments)
				],
				embeds: [...message.embeds, ...snapshots.flatMap(snapshot => snapshot.embeds)],
				mentions: [
					...new Map(
						[
							...message.mentions,
							...snapshots.flatMap(snapshot => snapshot.mentions)
						].map(user => [user.id, user])
					).values()
				],
				mentionRoleIds: [
					...new Set([
						...message.mentionRoleIds,
						...snapshots.flatMap(snapshot => snapshot.mentionRoleIds)
					])
				]
			});
		}

		const inspection = await compiled
			.inspect({
				content: message.content,
				authorId: message.author.id,
				guildId: message.guildId,
				channelId: message.channelId,
				parentChannelId,
				roleIds: message.member?.roles ?? [],
				administrator:
					message.member?.permissions.has(PermissionFlagsBits.Administrator) ??
					false,
				authorBot: message.author.bot,
				webhook: message.webhookId !== null,
				mentionCount: message.mentions.length,
				roleMentionCount: message.mentionRoleIds.length,
				mentionEveryone: message.mentionEveryone,
				attachmentCount: message.attachments.length,
				embedCount: message.embeds.length,
				timestamp: Date.now(),
				isEdit
			})
			.catch(error => {
				// The engine lost these rules, so the next message compiles them again.
				if (error instanceof AutomodError && error.code === "failed")
					this._compiled = null;

				throw error;
			});

		const matches = inspection.matches.map(match => {
			const rule = this._rules[match.ruleIndex]!;

			return {
				ruleId: rule.id,
				ruleName: rule.name,
				message,
				triggers: match.triggerIndexes.map((triggerIndex, index) => ({
					type: rule.triggers[triggerIndex]!.type,
					value: match.triggerValues[index]!
				})),
				actions: rule.actions,
				stopProcessing: rule.stop_processing
			};
		});

		return {
			matches,
			limitedRuleIds: inspection.limitedRuleIndexes.map(index => this._rules[index]!.id)
		};
	}

	/**
	 * Compiles the rules, once for every message that waits on them.
	 */
	private _compile(): Promise<AutomodRules> {
		this._compiled ??= automod.compile(this._config).catch(error => {
			// Rules that can't be compiled never will be. After anything else, the next message
			// tries again.
			if (!(error instanceof AutomodError && error.code === "invalid"))
				this._compiled = null;

			throw error;
		});

		return this._compiled;
	}
}
