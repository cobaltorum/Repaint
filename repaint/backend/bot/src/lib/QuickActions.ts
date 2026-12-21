import { Snowflake, PermissionFlagsBits } from "@discordjs/core";
import { GuildChannel, Member, MessageReactionAdd, User, Message } from "@repaint/discord-core";
import { QuickActionChannelScope } from "@repaint/config";
import {
	QuickMute,
	QuickPurge,
	InfractionAction,
	InfractionFlag,
	EvidenceKind
} from "@repaint/database";
import { RawFile } from "@discordjs/rest";
import {
	GuildResponseKey,
	ResponseRenderVariables,
	createExecutorMemberVariables,
	createEvidenceListVariables,
	createInfractionVariables,
	createTargetMemberVariables
} from "@repaint/responses";
import ms from "ms";
import { timeoutUntil } from "@repaint/utils";
import { GuildConfig } from "@config/GuildConfig.js";
import { client, database } from "@root/Runtime.js";
import { byModerator, infractionEvent, AuditLog } from "@lib/AuditLog.js";
import { captureError, formatUtcDate } from "@lib/Utils.js";
import { PurgeResult, purgeMessages } from "@lib/MessagePurge.js";
import { hasRoleHierarchy, findMissingDiscordPermission } from "@lib/Permissions.js";
import { formatAuditLogReason, isImmune, InfractionManager } from "@lib/infractions/Infractions.js";
import { sendLog, Logging } from "@lib/Logging.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { TranscriptManager } from "@lib/Transcripts.js";
import { InfractionActions } from "@lib/infractions/Management.js";
import { AutomaticInfractions } from "@lib/infractions/Automatic.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { MessageManager } from "@lib/Messages.js";
import { EvidenceManager } from "@lib/infractions/Evidence.js";

/**
 * The maximum number of resolved action lookups retained by one process.
 */
export const MaximumCachedActions = 10_000;

/**
 * How long a positive or negative action lookup remains cached.
 */
export const ActionCacheLifetime = 5 * 60 * 1_000;

/**
 * Complete custom emoji syntax accepted by the configuration command.
 */
export const CustomEmojiPattern = /^<(?<animated>a?):(?<name>[A-Za-z0-9_]+):(?<id>\d{17,20})>$/;

/**
 * A single complete Unicode emoji or joined emoji sequence.
 */
export const UnicodeEmojiPattern =
	/^(?:(?:\p{Regional_Indicator}{2})|(?:[#*0-9]\uFE0F?\u20E3)|(?:\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:\p{Emoji_Modifier})?(?:\u200D(?:\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:\p{Emoji_Modifier})?))*))$/u;

/**
 * A validated reaction identifier and its Discord display value.
 */
export interface QuickActionReaction {
	/**
	 * The stable value persisted for reaction matching.
	 */
	readonly identifier: string;

	/**
	 * The reaction formatted for Discord message content.
	 */
	readonly display: string;
}

/**
 * A bounded, expiring positive or negative quick-action lookup.
 */
export interface CachedAction<Action> {
	/**
	 * The configured action, or null when no action matched.
	 */
	readonly value: Action | null;

	/**
	 * The timestamp after which the lookup must be refreshed.
	 */
	readonly expiresAt: number;
}

/**
 * Context shared by quick mute and quick purge execution.
 */
export interface QuickActionExecutionContext {
	/**
	 * The gateway reaction that triggered the action.
	 */
	readonly reaction: MessageReactionAdd;

	/**
	 * The guild configuration controlling the action.
	 */
	readonly config: GuildConfig;

	/**
	 * The channel containing the reacted message.
	 */
	readonly channel: GuildChannel;

	/**
	 * The member who added the reaction.
	 */
	readonly executor: Member;

	/**
	 * The author of the reacted message: their member, or their user when they've left the guild.
	 */
	readonly target: Member | User;

	/**
	 * The stable reaction identifier.
	 */
	readonly reactionIdentifier: string;
}

/**
 * Data persisted for a new quick mute preset.
 */
export interface CreateQuickMuteData {
	/**
	 * The guild in which the preset may execute.
	 */
	readonly guildId: Snowflake;

	/**
	 * The member who owns the preset.
	 */
	readonly userId: Snowflake;

	/**
	 * The stable reaction identifier.
	 */
	readonly reaction: string;

	/**
	 * The timeout duration in milliseconds.
	 */
	readonly durationMs: number;

	/**
	 * The reason recorded with generated infractions.
	 */
	readonly reason: string;

	/**
	 * The number of recent target messages also deleted.
	 */
	readonly purgeAmount: number;
}

/**
 * Data persisted for a new quick purge preset.
 */
export interface CreateQuickPurgeData {
	/**
	 * The guild in which the preset may execute.
	 */
	readonly guildId: Snowflake;

	/**
	 * The member who owns the preset.
	 */
	readonly userId: Snowflake;

	/**
	 * The stable reaction identifier.
	 */
	readonly reaction: string;

	/**
	 * The number of recent target messages deleted.
	 */
	readonly purgeAmount: number;
}

/**
 * Checks whether a member may configure and execute quick mutes.
 *
 * @param member The member whose access should be checked.
 * @param config The guild configuration containing the allowed roles.
 * @returns Whether the member is an administrator or has an allowed quick-mute role.
 */
export function canUseQuickMutes(member: Member, config: GuildConfig): boolean {
	return hasAllowedQuickActionRole(member, config.data.quick_actions.mutes.allowed_roles);
}

/**
 * Checks whether a member may configure and execute quick purges.
 *
 * @param member The member whose access should be checked.
 * @param config The guild configuration containing the allowed roles.
 * @returns Whether the member is an administrator or has an allowed quick-purge role.
 */
export function canUseQuickPurges(member: Member, config: GuildConfig): boolean {
	return hasAllowedQuickActionRole(member, config.data.quick_actions.purges.allowed_roles);
}

/**
 * Checks a channel, its parent, and its category against configured scopes.
 *
 * @param channel The channel in which the action was triggered.
 * @param scopes The configured include and exclude scopes.
 * @returns Whether the action may execute in the channel.
 */
export function isQuickActionChannelInScope(
	channel: GuildChannel,
	scopes: readonly QuickActionChannelScope[]
): boolean {
	if (scopes.length === 0) return true;

	const channelIds = new Set<Snowflake>([channel.id]);
	if (channel.parentId) channelIds.add(channel.parentId);

	if (channel.isThread()) {
		const parent = client.state.channels.get(channel.parentId);
		if (parent?.isGuildBased() && parent.parentId) channelIds.add(parent.parentId);
	}

	let hasIncludes = false;
	let included = false;

	for (const scope of scopes) {
		if (scope.type === "Include") hasIncludes = true;
		if (!channelIds.has(scope.channel_id)) continue;
		if (scope.type === "Exclude") return false;

		included = true;
	}

	return !hasIncludes || included;
}

/**
 * Checks whether a member is an administrator or has one configured role.
 *
 * @param member The member whose access should be checked.
 * @param allowedRoles The role IDs allowed to use the action.
 * @returns Whether the member may use the action.
 */
function hasAllowedQuickActionRole(member: Member, allowedRoles: readonly Snowflake[]): boolean {
	return (
		member.permissions.has(PermissionFlagsBits.Administrator) ||
		allowedRoles.includes(member.guildId) ||
		member.roles.some(roleId => allowedRoles.includes(roleId))
	);
}

export class QuickActionStore {
	/**
	 * Recently resolved quick mute configurations.
	 */
	private static readonly _quickMutes = new Map<string, CachedAction<QuickMute>>();

	/**
	 * Recently resolved quick purge configurations
	 */
	private static readonly _quickPurges = new Map<string, CachedAction<QuickPurge>>();

	/**
	 * Gets one configured quick mute.
	 *
	 * @param guildId The guild containing the preset.
	 * @param userId The member who owns the preset.
	 * @param reaction The stable reaction identifier.
	 * @returns The configured quick mute, if one exists.
	 */
	public static getQuickMute(
		guildId: Snowflake,
		userId: Snowflake,
		reaction: string
	): Promise<QuickMute | undefined> {
		const key = this._cacheKey(guildId, userId, reaction);
		const cached = this._getCachedAction(this._quickMutes, key);
		if (cached !== undefined) return Promise.resolve(cached ?? undefined);

		return database
			.selectFrom("QuickMute")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("user_id", "=", userId)
			.where("reaction", "=", reaction)
			.executeTakeFirst()
			.then(action => {
				this._setCachedAction(this._quickMutes, key, action ?? null);
				return action;
			});
	}

	/**
	 * Gets one configured quick purge.
	 *
	 * @param guildId The guild containing the preset.
	 * @param userId The member who owns the preset.
	 * @param reaction The stable reaction identifier.
	 * @returns The configured quick purge, if one exists.
	 */
	public static getQuickPurge(
		guildId: Snowflake,
		userId: Snowflake,
		reaction: string
	): Promise<QuickPurge | undefined> {
		const key = this._cacheKey(guildId, userId, reaction);
		const cached = this._getCachedAction(this._quickPurges, key);
		if (cached !== undefined) return Promise.resolve(cached ?? undefined);

		return database
			.selectFrom("QuickPurge")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("user_id", "=", userId)
			.where("reaction", "=", reaction)
			.executeTakeFirst()
			.then(action => {
				this._setCachedAction(this._quickPurges, key, action ?? null);
				return action;
			});
	}

	/**
	 * Lists a member's quick mutes in one guild.
	 *
	 * @param guildId The guild containing the presets.
	 * @param userId The member who owns the presets.
	 * @returns The member's quick mutes.
	 */
	public static listQuickMutes(guildId: Snowflake, userId: Snowflake): Promise<QuickMute[]> {
		return database
			.selectFrom("QuickMute")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("user_id", "=", userId)
			.orderBy("reaction")
			.execute()
			.then(actions => {
				for (const action of actions) {
					this._setCachedAction(
						this._quickMutes,
						this._cacheKey(guildId, userId, action.reaction),
						action
					);
				}

				return actions;
			});
	}

	/**
	 * Lists a member's quick purges in one guild.
	 *
	 * @param guildId The guild containing the presets.
	 * @param userId The member who owns the presets.
	 * @returns The member's quick purges.
	 */
	public static listQuickPurges(guildId: Snowflake, userId: Snowflake): Promise<QuickPurge[]> {
		return database
			.selectFrom("QuickPurge")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("user_id", "=", userId)
			.orderBy("reaction")
			.execute()
			.then(actions => {
				for (const action of actions) {
					this._setCachedAction(
						this._quickPurges,
						this._cacheKey(guildId, userId, action.reaction),
						action
					);
				}

				return actions;
			});
	}

	/**
	 * Stores a quick mute configuration.
	 *
	 * @param data The preset to store.
	 * @returns A promise that resolves after the preset is stored and cached.
	 */
	public static async createQuickMute(data: CreateQuickMuteData): Promise<void> {
		await database
			.insertInto("QuickMute")
			.values({
				guild_id: data.guildId,
				user_id: data.userId,
				reaction: data.reaction,
				duration_ms: String(data.durationMs),
				reason: data.reason,
				purge_amount: data.purgeAmount
			})
			.execute();

		this._setCachedAction(
			this._quickMutes,
			this._cacheKey(data.guildId, data.userId, data.reaction),
			{
				guild_id: data.guildId,
				user_id: data.userId,
				reaction: data.reaction,
				duration_ms: String(data.durationMs),
				reason: data.reason,
				purge_amount: data.purgeAmount
			}
		);
	}

	/**
	 * Stores a quick purge configuration.
	 *
	 * @param data The preset to store.
	 * @returns A promise that resolves after the preset is stored and cached.
	 */
	public static async createQuickPurge(data: CreateQuickPurgeData): Promise<void> {
		await database
			.insertInto("QuickPurge")
			.values({
				guild_id: data.guildId,
				user_id: data.userId,
				reaction: data.reaction,
				purge_amount: data.purgeAmount
			})
			.execute();

		this._setCachedAction(
			this._quickPurges,
			this._cacheKey(data.guildId, data.userId, data.reaction),
			{
				guild_id: data.guildId,
				user_id: data.userId,
				reaction: data.reaction,
				purge_amount: data.purgeAmount
			}
		);
	}

	/**
	 * Removes one quick mute.
	 *
	 * @param guildId The guild containing the preset.
	 * @param userId The member who owns the preset.
	 * @param reaction The stable reaction identifier.
	 * @returns Whether the preset existed.
	 */
	public static async deleteQuickMute(
		guildId: Snowflake,
		userId: Snowflake,
		reaction: string
	): Promise<boolean> {
		const result = await database
			.deleteFrom("QuickMute")
			.where("guild_id", "=", guildId)
			.where("user_id", "=", userId)
			.where("reaction", "=", reaction)
			.executeTakeFirst();

		this._setCachedAction(this._quickMutes, this._cacheKey(guildId, userId, reaction), null);

		return result.numDeletedRows > 0n;
	}

	/**
	 * Removes one quick purge.
	 *
	 * @param guildId The guild containing the preset.
	 * @param userId The member who owns the preset.
	 * @param reaction The stable reaction identifier.
	 * @returns Whether the preset existed.
	 */
	public static async deleteQuickPurge(
		guildId: Snowflake,
		userId: Snowflake,
		reaction: string
	): Promise<boolean> {
		const result = await database
			.deleteFrom("QuickPurge")
			.where("guild_id", "=", guildId)
			.where("user_id", "=", userId)
			.where("reaction", "=", reaction)
			.executeTakeFirst();

		this._setCachedAction(this._quickPurges, this._cacheKey(guildId, userId, reaction), null);

		return result.numDeletedRows > 0n;
	}

	/**
	 * Removes every quick mute owned by a member.
	 *
	 * @param guildId The guild containing the presets.
	 * @param userId The member who owns the presets.
	 * @returns The number of removed presets.
	 */
	public static async clearQuickMutes(guildId: Snowflake, userId: Snowflake): Promise<number> {
		const result = await database
			.deleteFrom("QuickMute")
			.where("guild_id", "=", guildId)
			.where("user_id", "=", userId)
			.executeTakeFirst();

		this._deleteCachedActions(this._quickMutes, guildId, userId);

		return Number(result.numDeletedRows);
	}

	/**
	 * Removes every quick purge owned by a member.
	 *
	 * @param guildId The guild containing the presets.
	 * @param userId The member who owns the presets.
	 * @returns The number of removed presets.
	 */
	public static async clearQuickPurges(guildId: Snowflake, userId: Snowflake): Promise<number> {
		const result = await database
			.deleteFrom("QuickPurge")
			.where("guild_id", "=", guildId)
			.where("user_id", "=", userId)
			.executeTakeFirst();

		this._deleteCachedActions(this._quickPurges, guildId, userId);

		return Number(result.numDeletedRows);
	}

	/**
	 * Creates the stable key used by one action cache.
	 *
	 * @param guildId The guild containing the action.
	 * @param userId The member who owns the action.
	 * @param reaction The action's reaction identifier.
	 * @returns The cache key.
	 */
	private static _cacheKey(guildId: Snowflake, userId: Snowflake, reaction: string): string {
		return `${guildId}:${userId}:${reaction}`;
	}

	/**
	 * Resolves and refreshes one unexpired cached action.
	 *
	 * @param cache The action cache to inspect.
	 * @param key The action's stable cache key.
	 * @returns The cached action, null for a cached miss, or undefined when stale or absent.
	 */
	private static _getCachedAction<Action>(
		cache: Map<string, CachedAction<Action>>,
		key: string
	): Action | null | undefined {
		const cached = cache.get(key);
		if (!cached) return undefined;

		if (cached.expiresAt <= Date.now()) {
			cache.delete(key);
			return undefined;
		}

		cache.delete(key);
		cache.set(key, cached);
		return cached.value;
	}

	/**
	 * Stores one bounded positive or negative action lookup.
	 *
	 * @param cache The action cache to update.
	 * @param key The action's stable cache key.
	 * @param value The resolved action, or null for a negative lookup.
	 */
	private static _setCachedAction<Action>(
		cache: Map<string, CachedAction<Action>>,
		key: string,
		value: Action | null
	): void {
		cache.delete(key);
		cache.set(key, { value, expiresAt: Date.now() + ActionCacheLifetime });

		if (cache.size <= MaximumCachedActions) return;

		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}

	/**
	 * Removes every cached action owned by one member in one guild.
	 *
	 * @param cache The action cache to update.
	 * @param guildId The guild containing the actions.
	 * @param userId The member who owns the actions.
	 */
	private static _deleteCachedActions<Action>(
		cache: Map<string, CachedAction<Action>>,
		guildId: Snowflake,
		userId: Snowflake
	): void {
		const prefix = `${guildId}:${userId}:`;

		for (const key of cache.keys()) {
			if (key.startsWith(prefix)) cache.delete(key);
		}
	}
}

/**
 * Applies a configured quick mute and records it as an infraction.
 *
 * @param context The resolved reaction context.
 * @param quickMute The matching preset.
 * @returns A promise that resolves after execution and logging.
 */
export async function executeQuickMute(
	context: QuickActionExecutionContext,
	quickMute: QuickMute
): Promise<void> {
	const { reaction, config, channel, executor } = context;
	const variables = createQuickActionExecutionVariables(context);

	if (!canUseQuickMutes(executor, config)) {
		await sendQuickActionLog(config, "quick_mute.permission", variables);
		return;
	}

	// Only a member can be timed out.
	const target = "guildId" in context.target ? context.target : null;

	if (!target) {
		await sendQuickActionLog(config, "quick_mute.target_left", variables);
		return;
	}

	if ((target.communicationDisabledUntil?.getTime() ?? 0) > Date.now()) {
		await sendQuickActionLog(config, "quick_mute.already_muted", variables);
		return;
	}

	if (
		target.id === executor.id ||
		target.id === client.user.id ||
		target.permissions.has(PermissionFlagsBits.Administrator)
	) {
		await sendQuickActionLog(config, "quick_mute.invalid_target", variables);
		return;
	}

	if (isImmune(target, InfractionAction.Mute, config)) {
		await sendQuickActionLog(config, "quick_mute.immune", variables);
		return;
	}

	if (!hasRoleHierarchy(executor, target)) {
		await sendQuickActionLog(config, "quick_mute.hierarchy", variables);
		return;
	}

	const settings = config.data.quick_actions.mutes;
	const cannotMute = settings.require_discord_permissions
		? await findMissingDiscordPermission({
				config,
				member: executor,
				action: "Mute",
				skipsCommand: true
			})
		: null;

	if (cannotMute) {
		await sendQuickActionLog(config, "quick_mute.missing_discord_permission", {
			...variables,
			permission_reason: cannotMute
		});
		return;
	}

	const clientMember = await client
		.fetchGuildMember(target.guildId, client.user.id)
		.catch(() => null);

	if (!clientMember) {
		await sendQuickActionLog(config, "quick_mute.bot_permission", variables);
		return;
	}

	if (!hasRoleHierarchy(clientMember, target)) {
		BotErrorManager.record({
			code: "50013",
			guildId: config.id,
			targetId: target.id,
			operation: "Apply a quick mute: role hierarchy."
		});

		await sendQuickActionLog(config, "quick_mute.bot_hierarchy", variables);
		return;
	}

	if (!clientMember.permissions.has(PermissionFlagsBits.ModerateMembers)) {
		BotErrorManager.record({
			code: "50013",
			guildId: config.id,
			targetId: target.id,
			operation: "Apply a quick mute: missing permissions."
		});

		await sendQuickActionLog(config, "quick_mute.bot_permission", variables);
		return;
	}

	const durationMs = Number(quickMute.duration_ms);
	const expiresAt = new Date(Date.now() + durationMs);
	const infraction = await InfractionManager.storeInfraction({
		action: InfractionAction.Mute,
		flag: InfractionFlag.Quick,
		reason: quickMute.reason,
		guild_id: target.guildId,
		target_id: target.id,
		executor_id: executor.id,
		expires_at: expiresAt
	});

	try {
		await client.editGuildMember(
			target.guildId,
			target.id,
			{ communication_disabled_until: timeoutUntil(expiresAt) },
			{ reason: formatAuditLogReason(config, executor, infraction) }
		);
	} catch (error) {
		await InfractionManager.deleteInfraction(infraction).catch(rollbackError => {
			captureError(rollbackError, "Could not roll back a failed quick-mute infraction.", {
				component: "quick-actions",
				guildId: target.guildId,
				infractionId: infraction.id
			});
		});

		const sentryId = captureError(error, "Could not apply a quick mute.", {
			component: "quick-actions",
			guildId: target.guildId,
			executorId: executor.id,
			targetId: target.id
		});

		await sendQuickActionLog(config, "quick_mute.failed", {
			...variables,
			sentry_id: sentryId
		});

		return;
	}

	AuditLog.record(infractionEvent(infraction, byModerator(executor.id)));

	// The mute stands without its purge for someone who couldn't delete these messages.
	const cannotPurge =
		quickMute.purge_amount > 0 && settings.require_discord_permissions
			? await findMissingDiscordPermission({
					config,
					member: executor,
					action: "Delete",
					channel,
					skipsCommand: true
				})
			: null;

	if (cannotPurge)
		await sendLog({
			config,
			category: "quick_mute_results",
			key: "quick_purge.missing_discord_permission",
			variables: { ...variables, permission_reason: cannotPurge }
		});

	const purge =
		quickMute.purge_amount > 0 && !cannotPurge
			? await purgeMessages({
					guildId: target.guildId,
					channelId: channel.id,
					authorId: target.id,
					triggerMessageId: reaction.messageId,
					amount: Math.min(
						quickMute.purge_amount,
						config.data.quick_actions.mutes.purge_limit
					),
					reason: `Quick mute issued by ${executor.user.username} (${executor.id})`,
					actorId: executor.id
				})
			: { requested: 0, deleted: 0, deletedIds: [], failed: 0, messages: [] };

	const transcriptUrl = await createPurgeTranscript({
		config,
		channelId: channel.id,
		purge,
		title: "Quick mute purge"
	});

	const evidence =
		transcriptUrl && settings.purge_evidence
			? await EvidenceManager.store({
					infraction,
					authorId: executor.id,
					items: [{ kind: EvidenceKind.Link, content: transcriptUrl }]
				}).catch(error => {
					captureError(error, "Add a quick mute's purge to its evidence.", {
						component: "quick-actions",
						guildId: target.guildId,
						infractionId: infraction.id
					});
					return [];
				})
			: [];

	const completeVariables = {
		...variables,
		...createQuickPurgeVariables(purge),
		transcript_url: transcriptUrl,
		...createInfractionVariables(infraction),
		duration: ms(durationMs, { long: true })
	};

	void Promise.all([
		renderPurgedMessagesFile(config, completeVariables, purge).then(files =>
			sendQuickActionLog(config, "quick_mute.done", completeVariables, files)
		),
		sendQuickActionLog(config, "logging.quick_mute_done", completeVariables)
	]);

	// Logged like any other mute, so it shows with the server's infractions.
	InfractionActions.runInBackground(target.guildId, target.id, async () => {
		const infractionVariables = {
			...createExecutorMemberVariables(executor),
			...createTargetMemberVariables(target),
			...createInfractionVariables(infraction),
			...createEvidenceListVariables("infraction_evidence", evidence)
		};

		await InfractionActions.sendNotification(
			"mute.user_notify",
			config,
			infraction,
			infractionVariables
		);
		await InfractionActions.logInfraction("logging.mute_done", config, infractionVariables);
	});

	void InfractionActions.runCustomActions({ infraction, target, executor, config });
	void AutomaticInfractions.processInfractionThresholds({ target, infraction, config });
}

/**
 * Applies a configured quick purge. The author doesn't have to be in the guild: a purge only needs
 * their messages, so someone who posts and leaves can still be cleaned up after.
 *
 * @param context The resolved reaction context.
 * @param quickPurge The matching preset.
 * @returns A promise that resolves after execution and logging.
 */
export async function executeQuickPurge(
	context: QuickActionExecutionContext,
	quickPurge: QuickPurge
): Promise<void> {
	const { reaction, config, channel, executor, target } = context;
	const variables = createQuickActionExecutionVariables(context);

	if (!canUseQuickPurges(executor, config)) {
		await sendQuickActionLog(config, "quick_purge.permission", variables);
		return;
	}

	const cannotPurge = config.data.quick_actions.purges.require_discord_permissions
		? await findMissingDiscordPermission({
				config,
				member: executor,
				action: "Delete",
				channel,
				skipsCommand: true
			})
		: null;

	if (cannotPurge) {
		await sendQuickActionLog(config, "quick_purge.missing_discord_permission", {
			...variables,
			permission_reason: cannotPurge
		});
		return;
	}

	const clientMember = await client
		.fetchGuildMember(config.id, client.user.id)
		.catch(() => null);

	if (
		!clientMember ||
		!channel.permissionsFor(clientMember).has(PermissionFlagsBits.ManageMessages)
	) {
		await sendQuickActionLog(config, "quick_purge.bot_permission", variables);
		return;
	}

	const purge = await purgeMessages({
		guildId: config.id,
		channelId: channel.id,
		authorId: target.id,
		triggerMessageId: reaction.messageId,
		amount: Math.min(quickPurge.purge_amount, config.data.quick_actions.purges.maximum),
		reason: `Quick purge issued by ${executor.user.username} (${executor.id})`,
		actorId: executor.id
	});

	const transcriptUrl = await createPurgeTranscript({
		config,
		channelId: channel.id,
		purge,
		title: "Quick purge"
	});

	const completeVariables = {
		...variables,
		...createQuickPurgeVariables(purge),
		transcript_url: transcriptUrl
	};

	if (purge.deleted === 0) {
		await sendQuickActionLog(config, "quick_purge.empty", completeVariables);
		return;
	}

	void Promise.all([
		renderPurgedMessagesFile(config, completeVariables, purge).then(files =>
			sendQuickActionLog(
				config,
				purge.failed > 0 ? "quick_purge.failed" : "quick_purge.done",
				completeVariables,
				files
			)
		),
		sendQuickActionLog(config, "logging.quick_purge_done", completeVariables)
	]);
}

/**
 * Generates an optional transcript without making a successful purge report failure.
 *
 * @param data - The completed purge and its transcript settings.
 * @param data.config - The guild configuration controlling transcript enablement and retention.
 * @param data.channelId - The channel whose messages were purged.
 * @param data.purge - The purge result containing snapshots of successfully deleted messages.
 * @param data.title - The operation name displayed by the viewer.
 * @returns The transcript URL, or null when capture is disabled, empty, or unsuccessful.
 * @remarks Limit failures are recorded in Error Log; other generation failures use application diagnostics.
 */
export async function createPurgeTranscript(data: {
	config: GuildConfig;
	channelId: string;
	purge: PurgeResult;
	title: string;
}): Promise<string | null> {
	const transcriptUrl = await TranscriptManager.create({
		config: data.config,
		channelId: data.channelId,
		title: data.title,
		messages: data.purge.messages
	}).catch(error => {
		if (error instanceof RangeError) {
			BotErrorManager.record({
				code: "transcript_limit",
				guildId: data.config.id,
				channelId: data.channelId,
				operation: `Create a transcript for a ${data.title.toLowerCase()}.`
			});

			return null;
		}

		captureError(error, `Create a transcript for a ${data.title.toLowerCase()}.`, {
			guildId: data.config.id,
			channelId: data.channelId
		});
		return null;
	});

	await Logging.purge({
		config: data.config,
		channelId: data.channelId,
		purge: data.purge,
		transcriptUrl
	}).catch(error => {
		captureError(error, `Log a completed ${data.title.toLowerCase()}.`, {
			guildId: data.config.id,
			channelId: data.channelId
		});
	});

	return transcriptUrl;
}

/**
 * Creates the variables common to quick-action execution responses.
 *
 * @param context The resolved reaction context.
 * @returns The shared response variables.
 */
function createQuickActionExecutionVariables(context: QuickActionExecutionContext) {
	return {
		...createExecutorMemberVariables(context.executor),
		...createTargetMemberVariables(context.target),
		reaction: context.reactionIdentifier,
		reaction_display: context.reaction.emoji.toString(),
		channel_id: context.channel.id,
		channel_name: "name" in context.channel ? context.channel.name : "Unknown Channel",
		channel_mention: context.channel.toString()
	};
}

/**
 * Creates response variables from a purge result.
 *
 * @param purge The purge result.
 * @returns The purge response variables.
 */
function createQuickPurgeVariables(purge: PurgeResult) {
	return {
		purge_requested: purge.requested,
		purge_deleted: purge.deleted,
		purge_failed: purge.failed
	};
}

/**
 * Renders and sends one quick-action webhook response. Logs go to the quick mute or purge logs, and
 * everything else moderators see goes to the quick mute or purge results.
 *
 * @param config The guild configuration used to render and deliver the response.
 * @param key The response key to render.
 * @param variables The response variables.
 * @param files Files to attach, such as the purged messages.
 * @returns The sent webhook messages.
 */
async function sendQuickActionLog<Key extends GuildResponseKey>(
	config: GuildConfig,
	key: Key,
	variables: ResponseRenderVariables<Key>,
	files?: readonly RawFile[]
): Promise<Message[]> {
	const isMute = key.includes("quick_mute");
	const category = key.startsWith("logging.")
		? isMute
			? "quick_mutes"
			: "quick_purges"
		: isMute
			? "quick_mute_results"
			: "quick_purge_results";

	return sendLog({ config, category, key, variables, files });
}

/**
 * Renders the file of purged messages, which servers can edit or turn off.
 *
 * @param config The guild configuration.
 * @param variables The purge's response variables.
 * @param purge The purge.
 * @returns The file to attach, or none when no purged message was stored.
 */
async function renderPurgedMessagesFile(
	config: GuildConfig,
	variables: Omit<ResponseRenderVariables<"quick_purge.messages_file">, "purged_messages">,
	purge: PurgeResult
): Promise<RawFile[]> {
	if (!purge.messages.length) return [];

	const referenceIds = purge.messages.flatMap(message =>
		message.reference_id ? [message.reference_id] : []
	);
	const references = new Map(
		(referenceIds.length ? await MessageManager.getMany(config.id, referenceIds) : []).map(
			reference => [reference.id, reference]
		)
	);
	// shortcut: authors missing from the cache show as their ID; fetch them if that's common.
	const username = (id: string) =>
		id === variables.target_id
			? variables.target_username
			: (client.state.users.get(id)?.username ?? id);

	const file = config.renderText("quick_purge.messages_file", {
		...variables,
		purged_messages: [...purge.messages]
			.sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
			.map(message => {
				const reply = message.reference_id
					? references.get(message.reference_id)
					: undefined;

				return {
					id: message.id,
					author_id: message.author_id,
					author_username: username(message.author_id),
					created_date: formatUtcDate(message.created_at),
					content: MessageManager.formatContent(message),
					reply_author_id: reply?.author_id ?? null,
					reply_author_username: reply ? username(reply.author_id) : null,
					reply_content: reply ? MessageManager.formatContent(reply) : null
				};
			})
	});

	if (file.status === "invalid")
		BotErrorManager.record({
			code: "invalid_response",
			guildId: config.id,
			responseKey: "quick_purge.messages_file",
			operation: "Render the file of purged messages."
		});

	if (file.status !== "ready") return [];

	return [
		{
			name: `purged-messages-${variables.target_id}.txt`,
			data: Buffer.from(file.text, "utf8"),
			contentType: "text/plain; charset=utf-8"
		}
	];
}

export class QuickActionManager {
	/**
	 * Active executions owned by this manager, keyed by action type, guild, and message.
	 */
	private static readonly _locks = new Set<string>();

	/**
	 * Processes a guild reaction without fetching the reacted message.
	 *
	 * @param reaction The normalized reaction addition emitted by Client.
	 * @returns A promise that resolves after every matching quick action settles.
	 */
	public static async processReaction(reaction: MessageReactionAdd): Promise<void> {
		if (!reaction.guildId || reaction.userId === client.user.id) return;

		const channel = client.state.channels.get(reaction.channelId);
		if (!channel?.isGuildBased() || !channel.isTextBased()) return;

		const config = await ConfigManager.getGuildConfig(reaction.guildId);

		const reactionIdentifier = reaction.emoji.id ?? reaction.emoji.name;
		if (!reactionIdentifier) return;

		const mayMute =
			config.data.quick_actions.mutes.enabled &&
			isQuickActionChannelInScope(channel, config.data.quick_actions.mutes.channel_scopes);
		const mayPurge =
			config.data.quick_actions.purges.enabled &&
			isQuickActionChannelInScope(
				channel,
				config.data.quick_actions.purges.channel_scopes
			);

		if (!mayMute && !mayPurge) return;

		// The reactor's presets are cached, so check them before looking up the message's author,
		// which can need a store lookup. Most reactions match no preset.
		const [quickMute, quickPurge] = await Promise.all([
			mayMute
				? QuickActionStore.getQuickMute(
						reaction.guildId,
						reaction.userId,
						reactionIdentifier
					)
				: null,
			mayPurge
				? QuickActionStore.getQuickPurge(
						reaction.guildId,
						reaction.userId,
						reactionIdentifier
					)
				: null
		]);

		if (!quickMute && !quickPurge) return;

		const authorId =
			reaction.messageAuthorId ??
			(await MessageManager.get(reaction.guildId, reaction.messageId))?.author_id;
		if (!authorId || authorId === reaction.userId || authorId === client.user.id) return;

		const executor =
			reaction.member ??
			(await client.fetchGuildMember(reaction.guildId, reaction.userId).catch(() => null));

		if (!executor) return;

		// A purge works on authors who have left, since it only needs their messages. A mute
		// says they've left.
		const member = await client
			.fetchGuildMember(reaction.guildId, authorId)
			.catch(() => null);
		const target = member ?? (await client.fetchUser(authorId).catch(() => null));

		if (!target) return;

		const context = {
			reaction,
			config,
			channel,
			executor,
			target,
			reactionIdentifier
		};

		await Promise.all([
			quickMute
				? this._withLock("mute", context, () => executeQuickMute(context, quickMute))
				: null,
			quickPurge
				? this._withLock("purge", context, () => executeQuickPurge(context, quickPurge))
				: null
		]);
	}

	/**
	 * Validates a command-provided Unicode or guild emoji without a REST request.
	 *
	 * @param guildId The guild in which the custom emoji must exist.
	 * @param input The emoji supplied by the member.
	 * @returns The normalized reaction, or null when the input is invalid.
	 */
	public static validateReaction(guildId: Snowflake, input: string): QuickActionReaction | null {
		const value = input.trim();
		const custom = CustomEmojiPattern.exec(value);

		if (custom?.groups) {
			const emoji = client.state.guilds
				.get(guildId)
				?.emojis.find(entry => entry.id === custom.groups!.id);

			return emoji ? { identifier: emoji.id!, display: emoji.toString() } : null;
		}

		return UnicodeEmojiPattern.test(value) ? { identifier: value, display: value } : null;
	}

	/**
	 * Formats a persisted reaction identifier without making a REST request.
	 *
	 * @param guildId The guild that owns a possible custom emoji.
	 * @param identifier The persisted Unicode character or custom emoji ID.
	 * @returns A displayable reaction string.
	 */
	public static displayReaction(guildId: Snowflake, identifier: string): string {
		if (!/^\d{17,20}$/.test(identifier)) return identifier;

		return (
			client.state.guilds
				.get(guildId)
				?.emojis.find(emoji => emoji.id === identifier)
				?.toString() ?? `Unknown emoji (\`${identifier}\`)`
		);
	}

	/**
	 * Runs one action while suppressing concurrent delivery for the same target.
	 *
	 * @param type The type of action being executed.
	 * @param context The resolved reaction context.
	 * @param execute The action callback.
	 * @returns A promise that resolves after the callback settles.
	 */
	private static async _withLock(
		type: "mute" | "purge",
		context: QuickActionExecutionContext,
		execute: () => Promise<void>
	): Promise<void> {
		const key = `${type}:${context.reaction.guildId}:${context.target.id}`;
		if (this._locks.has(key)) return;

		this._locks.add(key);

		try {
			await execute();
		} catch (error) {
			captureError(error, "A quick action failed unexpectedly.", {
				component: "quick-actions",
				action: type,
				guildId: context.reaction.guildId,
				messageId: context.reaction.messageId,
				executorId: context.executor.id,
				targetId: context.target.id
			});
		} finally {
			this._locks.delete(key);
		}
	}
}
