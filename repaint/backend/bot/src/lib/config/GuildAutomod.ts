import { createHash } from "node:crypto";
import { PermissionFlagsBits } from "@discordjs/core";
import {
	AutomodConfig,
	AutomodRule,
	AutomodNameRule,
	FilledRule,
	ReadableDictionary,
	fillRuleDictionaries
} from "@repaint/config";
import { GuildMessage } from "@repaint/discord-core";
import { AutomodInspectionResult, AutomodClientError } from "@lib/AutomodClient.js";
import { automod } from "@root/Runtime.js";

/**
 * Recursively marks validated automod configuration as immutable.
 */
type DeepReadonly<Value> = Value extends readonly (infer Item)[]
	? readonly DeepReadonly<Item>[]
	: Value extends object
		? { readonly [Key in keyof Value]: DeepReadonly<Value[Key]> }
		: Value;

export default class GuildAutomod {
	/**
	 * The rules the service runs, with their dictionaries filled in, in the order the service
	 * reports matches by.
	 */
	private readonly _rules: readonly FilledRule<DeepReadonly<AutomodRule>>[];

	/**
	 * The name rules the tier runs, with their dictionaries filled in, in their saved order.
	 */
	public readonly nameRules: readonly FilledRule<DeepReadonly<AutomodNameRule>>[];

	/**
	 * The guild whose configuration is compiled by the service.
	 */
	private readonly _guildId: string;

	/**
	 * The serialized configuration sent only when the service needs it.
	 */
	private readonly _config: string;

	/**
	 * The stable revision used to detect stale service state.
	 */
	private readonly _revision: string;

	/**
	 * Whether this configuration enables automod inspection with at least one enabled rule.
	 */
	private readonly _enabled: boolean;

	/**
	 * The current configuration registration, when one is in progress or complete.
	 */
	private _registration: Promise<void> | null = null;

	/**
	 * The native memory last reported by the service.
	 */
	private _nativeMemoryUsage = 0;

	/**
	 * Constructs and compiles a guild automod configuration.
	 *
	 * @param guildId The Discord guild ID.
	 * @param config The validated automod configuration.
	 * @param dictionaries The guild's dictionaries, which rules take their lists from.
	 * @param limits How many rules and name rules the guild's tier runs. Rules past them are
	 * paused.
	 */
	public constructor(
		guildId: string,
		config: DeepReadonly<AutomodConfig>,
		dictionaries: readonly ReadableDictionary[],
		limits: { readonly rules: number; readonly nameRules: number }
	) {
		this._guildId = guildId;
		// Filling drops rules that can never match, so the service is only sent ones that can.
		this._rules = fillRuleDictionaries(
			GuildAutomod.activeRules(config.rules, limits.rules),
			dictionaries
		);
		this.nameRules = fillRuleDictionaries(
			GuildAutomod.activeRules(config.name_rules, limits.nameRules),
			dictionaries
		);
		// The service only runs enabled rules, so without any there's nothing to ask it.
		this._enabled = config.enabled && this._rules.some(rule => rule.enabled);
		this._config = JSON.stringify({ enabled: config.enabled, rules: this._rules });
		this._revision = createHash("sha256").update(this._config).digest("base64url");
	}

	/**
	 * The approximate native matcher memory retained by the engine.
	 */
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

	public get nativeMemoryUsage(): number {
		return this._nativeMemoryUsage;
	}

	/**
	 * Inspects a message through the machine-local automod service.
	 *
	 * @param message The new guild message to inspect.
	 * @param isEdit Whether stateful spam triggers must be skipped.
	 * @returns Every rule allowed to execute for the message.
	 */
	public async inspect(message: GuildMessage, isEdit = false): Promise<AutomodInspectionResult> {
		if (!this._enabled) return { matches: [], limitedRuleIds: [] };

		await this._register();

		const channel = message.channel;
		const parentChannelId =
			channel && "parentId" in channel ? (channel.parentId ?? null) : null;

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

		const input = {
			content: message.content,
			authorId: message.author.id,
			guildId: message.guildId,
			channelId: message.channelId,
			parentChannelId,
			roleIds: message.member?.roles ?? [],
			administrator:
				message.member?.permissions.has(PermissionFlagsBits.Administrator) ?? false,
			authorBot: message.author.bot,
			webhook: message.webhookId !== null,
			mentionCount: message.mentions.length,
			roleMentionCount: message.mentionRoleIds.length,
			mentionEveryone: message.mentionEveryone,
			attachmentCount: message.attachments.length,
			embedCount: message.embeds.length,
			timestamp: Date.now(),
			isEdit
		};
		const inspection = await automod.inspect({
			guildId: this._guildId,
			revision: this._revision,
			config: this._config,
			message: input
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
	 * Ensures the service holds this exact guild configuration revision.
	 */
	private async _register(): Promise<void> {
		if (this._registration) return this._registration;

		this._registration = automod
			.upsertGuild(this._guildId, this._revision, this._config)
			.then(memoryUsage => {
				this._nativeMemoryUsage = memoryUsage;
			})
			.catch(error => {
				if (!(error instanceof AutomodClientError && error.code === 1)) {
					this._registration = null;
				}

				throw error;
			});

		return this._registration;
	}
}
