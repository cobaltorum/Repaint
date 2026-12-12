import {
	RESTPostAPIApplicationCommandsJSONBody,
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	Snowflake
} from "@discordjs/core";
import { ResponseRenderResult } from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage } from "@repaint/discord-core";
import { BY_REPAINT, byExecutor, AuditLog } from "@lib/AuditLog.js";
import { captureError, isDiscordNotFoundError, isHiddenChannel } from "@lib/Utils.js";
import { client, database } from "@root/Runtime.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";
import Lock, {
	ChannelLockOptions,
	LOCKABLE_CHANNEL_TYPES,
	LockInvocation,
	OverwriteChange,
	REQUIRED_BOT_PERMISSIONS
} from "@root/commands/Lock.js";

/**
 * The reason recorded when a timed lock ends on its own.
 */
const EXPIRED_LOCK_REASON = "The lock expired.";

/**
 * The most expired locks handled in one job tick.
 */
const EXPIRATION_BATCH_SIZE = 100;

/**
 * How long before a timed lock that couldn't be lifted is tried again.
 */
const EXPIRATION_RETRY_MS = 10 * 60 * 1_000;

/**
 * How long a timed lock is retried before it's left for a moderator to unlock.
 */
const EXPIRATION_GIVE_UP_MS = 24 * 60 * 60 * 1_000;

/**
 * The most channels whose failing timed unlocks are remembered.
 */
const MAX_FAILING_EXPIRATIONS = 10_000;

/**
 * Why a timed lock couldn't be lifted, as the Error Log's codes have it: Repaint can't reach the
 * channel, or lacks permissions in it.
 */
type ExpirationFault = "50001" | "50013";

/**
 * The outcome of unlocking one channel.
 */
export type UnlockResult =
	| { readonly status: "unlocked" }
	| { readonly status: "not_locked" }
	| { readonly status: "bot_permission"; readonly permission: string }
	| { readonly status: "failed" };

/**
 * Unlocks a channel, restoring each role's overwrite to its state before the lock.
 */
export default class Unlock extends Command {
	public constructor() {
		super({
			name: "unlock",
			category: "Moderation",
			examples: ["", "#general Raid is over"],
			description: "Unlock a channel, restoring the permissions its lock removed."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			description: this.description,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ManageMessages.toString(),
			options: [
				{
					name: "channel",
					description: "The channel to unlock. Defaults to this channel.",
					type: ApplicationCommandOptionType.Channel,
					channel_types: [...LOCKABLE_CHANNEL_TYPES]
				},
				{
					name: "reason",
					description: "The reason for unlocking the channel.",
					type: ApplicationCommandOptionType.String,
					max_length: 1_024
				}
			]
		};
	}

	public executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		return this._execute(
			interaction.options.getChannel("channel")?.id ?? interaction.channelId,
			{
				reason: interaction.options.getString("reason"),
				executor: interaction.member,
				config,
				expiresAt: null
			}
		);
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const channel = await args.getChannel();

		return this._execute(channel?.id ?? message.channelId, {
			reason: args.restString(),
			executor: message.member!,
			config,
			expiresAt: null
		});
	}

	/**
	 * Unlocks one channel and notifies it.
	 *
	 * @param channelId The channel to unlock, or null when none could be resolved.
	 * @param data The moderator, reason, and configuration.
	 * @returns The rendered command response.
	 */
	private async _execute(
		channelId: Snowflake | null,
		data: LockInvocation
	): Promise<ResponseRenderResult> {
		const invalid = Lock.validateReason(data);
		if (invalid) return invalid;

		const channel = channelId
			? await Lock.fetchLockableChannel(data.executor.guildId, channelId)
			: null;
		if (!channel) return data.config.render("lock.invalid_channel", {});

		const variables = Lock.channelVariables(channel, data);
		const result = await Unlock.unlockChannel(Lock.lockOptions(channel, data));

		switch (result.status) {
			case "unlocked":
				AuditLog.record({
					guildId: channel.guildId,
					action: "channel_unlocked",
					actor: byExecutor(data.executor.id, client.user.id),
					channelId: channel.id,
					reason: data.reason
				});
				await Lock.notify(
					channel,
					data.config.render("unlock.notification", variables)
				);
				return data.config.render("unlock.done", variables);
			case "not_locked":
				return data.config.render("unlock.not_locked", variables);
			case "bot_permission":
				return data.config.render("lock.bot_permission", {
					...variables,
					permission_name: result.permission
				});
			case "failed":
				return data.config.render("unlock.failed", variables);
		}
	}

	/**
	 * Restores each locked role's overwrite in a channel.
	 *
	 * @remarks Roles Repaint locked are restored from their stored state, even when they are no
	 * longer configured. Configured roles without a stored state, such as a channel locked by
	 * hand, have the lock permissions removed from their denied permissions.
	 * @param data The channel, roles, and permissions to unlock.
	 * @returns The outcome of the unlock.
	 */
	public static async unlockChannel(data: ChannelLockOptions): Promise<UnlockResult> {
		const { channel, permissions } = data;

		// A hidden channel's overwrites are placeholders. Read as real, every stored lock would
		// look lifted already, and would be forgotten.
		if (isHiddenChannel(channel))
			return { status: "bot_permission", permission: "View Channel" };

		const stored = await Lock.getStoredLocks(channel.id);
		const roleIds = new Set([
			...Lock.existingRoles(channel.guildId, data.roleIds),
			...stored.keys()
		]);
		const changes: OverwriteChange[] = [];
		const stale: Snowflake[] = [];
		let changedBits = 0n;

		for (const roleId of roleIds) {
			const overwrite = channel.permissionOverwrites.get(roleId);
			const previous = stored.get(roleId);
			const allow = overwrite?.allow.bitField ?? 0n;
			const deny = overwrite?.deny.bitField ?? 0n;
			const nextDeny = deny & ~(previous?.denied ?? permissions);
			const nextAllow = (allow | (previous?.allowed ?? 0n)) & ~nextDeny;

			if (!overwrite || (nextDeny === deny && nextAllow === allow)) {
				if (previous) stale.push(roleId);
				continue;
			}

			changedBits |= (deny ^ nextDeny) | (allow ^ nextAllow);
			changes.push({
				roleId,
				allow: nextAllow,
				deny: nextDeny,
				isRemoved: Boolean(previous?.isCreated) && !nextAllow && !nextDeny
			});
		}

		// What a lock stored is the only record of what to put back, so it's forgotten only once
		// the lock is lifted, never before Repaint has checked it can lift it.
		if (!changes.length) {
			if (stale.length) await Lock.forgetLocks(channel.id, stale);
			await Lock.setExpiration(channel, null);
			return { status: "not_locked" };
		}

		const botMember = await client.fetchGuildMember(channel.guildId, client.user.id);
		const current = channel.permissionsFor(botMember);

		if (!current.has(PermissionFlagsBits.Administrator)) {
			const missing = Lock.missingPermission(
				current.bitField,
				REQUIRED_BOT_PERMISSIONS | changedBits
			);

			if (missing) return { status: "bot_permission", permission: missing };
		}

		try {
			await Lock.writeOverwrites(
				channel,
				changes,
				Lock.auditLogReason("Unlocked", data.executor, data.reason)
			);
		} catch (error) {
			captureError(error, "Could not unlock the channel.", {
				guild_id: channel.guildId,
				channel_id: channel.id
			});
			return { status: "failed" };
		}

		const restored = changes
			.map(change => change.roleId)
			.filter(roleId => stored.has(roleId));
		const lifted = [...stale, ...restored];
		if (lifted.length) await Lock.forgetLocks(channel.id, lifted);

		await Lock.setExpiration(channel, null);
		return { status: "unlocked" };
	}

	/**
	 * Unlocks the channels whose timed locks have ended in guilds this process serves.
	 *
	 * @remarks Each schedule is claimed before its channel is unlocked, so two ticks cannot
	 * unlock the same channel.
	 * @returns A promise that resolves once the due locks are handled.
	 */
	public static async processExpirations(): Promise<void> {
		const due = await database
			.selectFrom("ChannelLockExpiration")
			.selectAll()
			.where("expires_at", "<=", new Date())
			.limit(EXPIRATION_BATCH_SIZE)
			.execute();

		for (const expiration of due) {
			if (!client.state.guilds.get(expiration.guild_id)) continue;

			const claimed = await database
				.deleteFrom("ChannelLockExpiration")
				.where("channel_id", "=", expiration.channel_id)
				.where("expires_at", "<=", new Date())
				.returning("channel_id")
				.executeTakeFirst();

			if (!claimed) continue;

			await Unlock._expire(expiration.guild_id, expiration.channel_id).catch(
				(error: unknown) => {
					captureError(error, "Could not unlock a channel whose lock expired.", {
						guild_id: expiration.guild_id,
						channel_id: expiration.channel_id
					});
				}
			);
		}
	}

	/**
	 * When each channel's timed unlock first failed, and when it's next tried, by channel ID. Held
	 * in memory, so a restart tries for another day.
	 */
	private static readonly _failingExpirations = new Map<
		Snowflake,
		{ since: number; retryAt: number }
	>();

	/**
	 * Unlocks a channel whose timed lock ended and notifies it. A lock that can't be lifted keeps
	 * what it stored and is tried again, every 10 minutes for a day.
	 *
	 * @param guildId The guild that owns the channel.
	 * @param channelId The channel to unlock.
	 * @returns A promise that resolves once the channel is handled.
	 */
	private static async _expire(guildId: Snowflake, channelId: Snowflake): Promise<void> {
		let fetched;

		try {
			fetched = await client.fetchChannel(channelId);
		} catch (error) {
			// Only a channel Discord says is gone takes its lock with it. Losing sight of it may
			// pass.
			if (isDiscordNotFoundError(error)) return Unlock._forgetExpired(channelId);

			if ((error as { status?: unknown }).status !== 403)
				captureError(error, "Could not fetch a channel whose lock expired.", {
					guild_id: guildId,
					channel_id: channelId
				});

			return Unlock._retryExpiration(guildId, channelId, "50001");
		}

		const channel = Lock.asLockableChannel(fetched, guildId);
		if (!channel) return Unlock._forgetExpired(channelId);

		const [config, executor] = await Promise.all([
			ConfigManager.getGuildConfig(guildId),
			client.fetchGuildMember(guildId, client.user.id)
		]);
		const data: LockInvocation = {
			executor,
			config,
			reason: EXPIRED_LOCK_REASON,
			expiresAt: null
		};
		const result = await Unlock.unlockChannel(Lock.lockOptions(channel, data));

		if (result.status === "bot_permission" || result.status === "failed") {
			const isUnreachable =
				result.status === "bot_permission" && result.permission === "View Channel";
			return Unlock._retryExpiration(
				guildId,
				channelId,
				isUnreachable ? "50001" : "50013"
			);
		}

		Unlock._failingExpirations.delete(channelId);

		if (result.status === "unlocked")
			AuditLog.record({
				guildId,
				action: "channel_unlocked",
				actor: BY_REPAINT,
				channelId,
				note: "Its lock ran out"
			});

		if (result.status === "unlocked")
			await Lock.notify(
				channel,
				config.render("unlock.notification", Lock.channelVariables(channel, data))
			);
	}

	/**
	 * Forgets everything stored about a lock whose channel is gone.
	 *
	 * @param channelId The channel.
	 */
	private static async _forgetExpired(channelId: Snowflake): Promise<void> {
		Unlock._failingExpirations.delete(channelId);
		await Lock.forgetLocks(channelId);
	}

	/**
	 * Tells the Error Log a timed lock couldn't be lifted, and schedules another try unless it
	 * has been failing for a day.
	 *
	 * @param guildId The guild that owns the channel.
	 * @param channelId The channel.
	 * @param fault What stopped it.
	 */
	private static async _retryExpiration(
		guildId: Snowflake,
		channelId: Snowflake,
		fault: ExpirationFault
	): Promise<void> {
		const now = Date.now();
		const known = Unlock._failingExpirations.get(channelId);
		// A retry that never came was cancelled by a moderator unlocking or locking again, so
		// this is another lock's first failure.
		const since = known && now <= known.retryAt + EXPIRATION_RETRY_MS ? known.since : now;
		const isGivingUp = now - since >= EXPIRATION_GIVE_UP_MS;

		BotErrorManager.record({
			code: fault,
			guildId,
			channelId,
			operation: isGivingUp
				? "Unlock a channel whose timed lock ended. Repaint stopped trying after a day; unlock it by hand."
				: "Unlock a channel whose timed lock ended. Repaint tries again every 10 minutes for a day."
		});

		Unlock._failingExpirations.delete(channelId);
		if (isGivingUp) return;

		const retryAt = now + EXPIRATION_RETRY_MS;
		Unlock._failingExpirations.set(channelId, { since, retryAt });

		if (Unlock._failingExpirations.size > MAX_FAILING_EXPIRATIONS)
			Unlock._failingExpirations.delete(Unlock._failingExpirations.keys().next().value!);

		// A schedule set since, such as by locking the channel again, is left as it is.
		await database
			.insertInto("ChannelLockExpiration")
			.values({ channel_id: channelId, guild_id: guildId, expires_at: new Date(retryAt) })
			.onConflict(conflict => conflict.column("channel_id").doNothing())
			.execute();
	}
}
