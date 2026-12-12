import {
	RESTPostAPIApplicationCommandsJSONBody,
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	ChannelType,
	InteractionContextType,
	OverwriteType,
	PermissionFlagsBits,
	Snowflake
} from "@discordjs/core";
import { LockPermission } from "@repaint/config";
import { PermanentExpirationRegex, parseDuration } from "@repaint/utils";
import { ResponseRenderResult, createExecutorMemberVariables } from "@repaint/responses";
import {
	AnnouncementChannel,
	Channel,
	ChatInputCommandInteraction,
	ForumChannel,
	GuildMessage,
	MediaChannel,
	Member,
	PermissionOverwrite,
	PermissionsBitField,
	StageChannel,
	TextChannel,
	VoiceChannel,
	resolveChannelPermissions
} from "@repaint/discord-core";
import { byExecutor, AuditLog } from "@lib/AuditLog.js";
import { captureError, isHiddenChannel, truncate } from "@lib/Utils.js";
import { client, database } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";

/**
 * The channel types whose permission overwrites a lock may change.
 */
export const LOCKABLE_CHANNEL_TYPES = [
	ChannelType.GuildText,
	ChannelType.GuildAnnouncement,
	ChannelType.GuildVoice,
	ChannelType.GuildStageVoice,
	ChannelType.GuildForum,
	ChannelType.GuildMedia
] as const;

/**
 * The lockable channel types, for constant-time checks.
 */
const LOCKABLE_CHANNEL_TYPE_SET: ReadonlySet<ChannelType> = new Set(LOCKABLE_CHANNEL_TYPES);

/**
 * The permissions Repaint keeps in a channel so it can still change the channel's overwrites.
 */
export const REQUIRED_BOT_PERMISSIONS =
	PermissionFlagsBits.ManageRoles | PermissionFlagsBits.ViewChannel;

/**
 * Permission names shown to moderators where Discord's flag name differs from its interface.
 */
const PERMISSION_DISPLAY_NAMES: Readonly<
	Partial<Record<keyof typeof PermissionFlagsBits, string>>
> = {
	ManageRoles: "Manage Permissions",
	ViewChannel: "View Channel"
};

/**
 * The longest reason a moderator may give for a lock.
 */
const MAX_REASON_LENGTH = 1_024;

/**
 * The shortest time a timed lock may last, in milliseconds.
 */
const MIN_LOCK_DURATION_MS = 60_000;

/**
 * The longest time a timed lock may last, in milliseconds.
 */
const MAX_LOCK_DURATION_MS = 365 * 24 * 60 * 60 * 1_000;

/**
 * A channel whose permission overwrites a lock may change.
 */
export type LockableChannel =
	TextChannel | AnnouncementChannel | VoiceChannel | StageChannel | ForumChannel | MediaChannel;

/**
 * The outcome of locking one channel.
 */
export type LockResult =
	| { readonly status: "locked" }
	| { readonly status: "already_locked" }
	| { readonly status: "bot_permission"; readonly permission: string }
	| { readonly status: "bot_lockout" }
	| { readonly status: "failed" };

/**
 * The data needed to lock or unlock one channel.
 */
export interface ChannelLockOptions {
	/**
	 * The channel to change.
	 */
	readonly channel: LockableChannel;

	/**
	 * The roles whose overwrites are changed.
	 */
	readonly roleIds: readonly Snowflake[];

	/**
	 * The permissions a lock denies.
	 */
	readonly permissions: bigint;

	/**
	 * The member who requested the change.
	 */
	readonly executor: Member;

	/**
	 * The reason given by the moderator.
	 */
	readonly reason: string | null;
}

/**
 * The moderator, reason, and configuration shared by every lock command invocation.
 */
export interface LockInvocation {
	/**
	 * The member who ran the command.
	 */
	readonly executor: Member;

	/**
	 * The reason given by the moderator, or null when none was given.
	 */
	readonly reason: string | null;

	/**
	 * The configuration of the guild the command ran in.
	 */
	readonly config: GuildConfig;

	/**
	 * When the lock ends on its own, or null when it lasts until it is removed.
	 */
	readonly expiresAt: Date | null;
}

/**
 * A parsed lock duration.
 */
export interface LockExpiration {
	/**
	 * Whether the duration was valid.
	 */
	readonly isValid: boolean;

	/**
	 * When the lock ends, or null when it lasts until it is removed.
	 */
	readonly expiresAt: Date | null;
}

/**
 * The stored state of one role's overwrite before it was locked.
 */
export interface StoredLock {
	/**
	 * The permissions the lock denied that the overwrite did not already deny.
	 */
	readonly denied: bigint;

	/**
	 * The permissions the overwrite allowed before the lock removed them.
	 */
	readonly allowed: bigint;

	/**
	 * Whether the lock created the overwrite.
	 */
	readonly isCreated: boolean;
}

/**
 * One role overwrite a lock or unlock is about to write.
 */
export interface OverwriteChange {
	/**
	 * The role whose overwrite changes.
	 */
	readonly roleId: Snowflake;

	/**
	 * The overwrite's new allowed permissions.
	 */
	readonly allow: bigint;

	/**
	 * The overwrite's new denied permissions.
	 */
	readonly deny: bigint;

	/**
	 * Whether the overwrite is deleted instead of written, because the lock created it and it
	 * is now empty.
	 */
	readonly isRemoved?: boolean;
}

/**
 * The variables describing one locked or unlocked channel.
 */
export type ChannelLockVariables = ReturnType<typeof createExecutorMemberVariables> & {
	channel_id: string;
	channel_mention: string;
	lock_reason: string | null;
	lock_expires_timestamp: number | null;
};

export default class Lock extends Command {
	public constructor() {
		super({
			name: "lock",
			category: "Moderation",
			examples: ["", "#general Raid in progress", "#general 30m Raid in progress"],
			description: "Lock a channel so the configured roles can't send messages in it."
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
					description: "The channel to lock. Defaults to this channel.",
					type: ApplicationCommandOptionType.Channel,
					channel_types: [...LOCKABLE_CHANNEL_TYPES]
				},
				{
					name: "duration",
					description:
						"How long the lock lasts, such as 30m or 2h. Lasts until unlocked by default.",
					type: ApplicationCommandOptionType.String,
					max_length: 32
				},
				{
					name: "reason",
					description: "The reason for locking the channel.",
					type: ApplicationCommandOptionType.String,
					max_length: MAX_REASON_LENGTH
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
			interaction.options.getString("duration"),
			{
				reason: interaction.options.getString("reason"),
				executor: interaction.member,
				config
			}
		);
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const channel = await args.getChannel();
		const duration = args.getDuration();

		return this._execute(channel?.id ?? message.channelId, duration, {
			reason: args.restString(),
			executor: message.member!,
			config
		});
	}

	/**
	 * Locks one channel and notifies it.
	 *
	 * @param channelId The channel to lock, or null when none could be resolved.
	 * @param duration How long the lock lasts, or null when it lasts until it is removed.
	 * @param invocation The moderator, reason, and configuration.
	 * @returns The rendered command response.
	 */
	private async _execute(
		channelId: Snowflake | null,
		duration: string | null,
		invocation: Omit<LockInvocation, "expiresAt">
	): Promise<ResponseRenderResult> {
		const expiration = Lock.parseExpiration(duration);

		if (!expiration.isValid)
			return invocation.config.render(
				"lock.invalid_duration",
				createExecutorMemberVariables(invocation.executor)
			);

		const data: LockInvocation = { ...invocation, expiresAt: expiration.expiresAt };
		const invalid = Lock.validateReason(data);
		if (invalid) return invalid;

		const channel = channelId
			? await Lock.fetchLockableChannel(data.executor.guildId, channelId)
			: null;
		if (!channel) return data.config.render("lock.invalid_channel", {});

		const variables = Lock.channelVariables(channel, data);
		const result = await Lock.lockChannel(Lock.lockOptions(channel, data));

		switch (result.status) {
			case "locked":
				AuditLog.record({
					guildId: channel.guildId,
					action: "channel_locked",
					actor: byExecutor(data.executor.id, client.user.id),
					channelId: channel.id,
					reason: data.reason,
					until: data.expiresAt
				});
				await Lock.setExpiration(channel, data.expiresAt);
				await Lock.notify(channel, data.config.render("lock.notification", variables));
				return data.config.render("lock.done", variables);
			case "already_locked":
				return data.config.render("lock.already_locked", variables);
			case "bot_permission":
				return data.config.render("lock.bot_permission", {
					...variables,
					permission_name: result.permission
				});
			case "bot_lockout":
				return data.config.render("lock.bot_lockout", variables);
			case "failed":
				return data.config.render("lock.failed", variables);
		}
	}

	/**
	 * Denies the lock permissions to each role in a channel.
	 *
	 * @param data The channel, roles, and permissions to lock.
	 * @returns The outcome of the lock.
	 */
	public static async lockChannel(data: ChannelLockOptions): Promise<LockResult> {
		const { channel, permissions } = data;

		// Locking replaces the channel's overwrites, so writing back placeholders would remove the
		// real ones.
		if (isHiddenChannel(channel))
			return { status: "bot_permission", permission: "View Channel" };

		const botMember = await client.fetchGuildMember(channel.guildId, client.user.id);
		const current = channel.permissionsFor(botMember);
		const isAdministrator = current.has(PermissionFlagsBits.Administrator);

		if (!isAdministrator) {
			const missing = Lock.missingPermission(
				current.bitField,
				REQUIRED_BOT_PERMISSIONS | permissions
			);

			if (missing) return { status: "bot_permission", permission: missing };
		}

		const stored = await Lock.getStoredLocks(channel.id);
		const changes: (OverwriteChange & { readonly lock: StoredLock })[] = [];

		for (const roleId of Lock.existingRoles(channel.guildId, data.roleIds)) {
			const overwrite = channel.permissionOverwrites.get(roleId);
			const allow = overwrite?.allow.bitField ?? 0n;
			const deny = overwrite?.deny.bitField ?? 0n;
			const denied = permissions & ~deny;

			if (!denied) continue;

			const previous = stored.get(roleId);

			changes.push({
				roleId,
				allow: allow & ~permissions,
				deny: deny | permissions,
				lock: {
					denied: denied | (previous?.denied ?? 0n),
					allowed: (allow & permissions) | (previous?.allowed ?? 0n),
					isCreated: previous ? previous.isCreated : !overwrite
				}
			});
		}

		if (!changes.length) return { status: "already_locked" };

		if (!isAdministrator && !Lock._keepsAccess(channel, botMember, changes, permissions))
			return { status: "bot_lockout" };

		try {
			await Lock.writeOverwrites(
				channel,
				changes,
				Lock.auditLogReason("Locked", data.executor, data.reason)
			);
		} catch (error) {
			captureError(error, "Could not lock the channel.", {
				guild_id: channel.guildId,
				channel_id: channel.id
			});
			return { status: "failed" };
		}

		await database
			.insertInto("ChannelLock")
			.values(
				changes.map(change => ({
					channel_id: channel.id,
					role_id: change.roleId,
					guild_id: channel.guildId,
					denied: change.lock.denied.toString(),
					allowed: change.lock.allowed.toString(),
					created: change.lock.isCreated
				}))
			)
			.onConflict(conflict =>
				conflict.columns(["channel_id", "role_id"]).doUpdateSet(update => ({
					denied: update.ref("excluded.denied"),
					allowed: update.ref("excluded.allowed"),
					created: update.ref("excluded.created")
				}))
			)
			.execute();

		return { status: "locked" };
	}

	/**
	 * Resolves a channel in the guild that a lock can change.
	 *
	 * @param guildId The guild the command ran in.
	 * @param channelId The channel to resolve.
	 * @returns The channel, or null when it is missing, elsewhere, or not lockable.
	 */
	public static async fetchLockableChannel(
		guildId: Snowflake,
		channelId: Snowflake
	): Promise<LockableChannel | null> {
		const channel = await client.fetchChannel(channelId).catch(() => null);
		return Lock.asLockableChannel(channel, guildId);
	}

	/**
	 * Gets a channel as one of a guild's that can be locked.
	 *
	 * @param channel A fetched channel, or null.
	 * @param guildId The guild it has to belong to.
	 * @returns The channel, or null when it isn't one of the guild's lockable channels.
	 */
	public static asLockableChannel(
		channel: Channel | null,
		guildId: Snowflake
	): LockableChannel | null {
		if (!channel?.isGuildBased() || channel.guildId !== guildId) return null;

		return LOCKABLE_CHANNEL_TYPE_SET.has(channel.type) ? (channel as LockableChannel) : null;
	}

	/**
	 * Builds the lock options from the guild's lock settings.
	 *
	 * @param channel The channel to change.
	 * @param data The moderator, reason, and configuration.
	 * @returns The channel, roles, and permissions to lock or unlock.
	 */
	public static lockOptions(channel: LockableChannel, data: LockInvocation): ChannelLockOptions {
		const settings = data.config.data.lockdown;

		return {
			channel,
			roleIds: settings.locked_roles.length
				? [...settings.locked_roles]
				: [data.executor.guildId],
			permissions: Lock._resolvePermissions(settings.denied_permissions),
			executor: data.executor,
			reason: data.reason
		};
	}

	/**
	 * Parses how long a lock lasts.
	 *
	 * @param duration The duration given by the moderator, or null when none was given.
	 * @returns Whether the duration is valid, and when the lock ends.
	 */
	public static parseExpiration(duration: string | null): LockExpiration {
		if (duration === null || PermanentExpirationRegex.test(duration.trim()))
			return { isValid: true, expiresAt: null };

		const durationMs = parseDuration(duration);

		if (
			durationMs === null ||
			durationMs < MIN_LOCK_DURATION_MS ||
			durationMs > MAX_LOCK_DURATION_MS
		)
			return { isValid: false, expiresAt: null };

		return { isValid: true, expiresAt: new Date(Date.now() + durationMs) };
	}

	/**
	 * Schedules a locked channel to unlock on its own, or clears its schedule.
	 *
	 * @param channel The locked channel.
	 * @param expiresAt When the channel unlocks, or null to keep it locked until it is unlocked.
	 * @returns A promise that resolves once the schedule is stored.
	 */
	public static async setExpiration(
		channel: LockableChannel,
		expiresAt: Date | null
	): Promise<void> {
		if (!expiresAt) {
			await database
				.deleteFrom("ChannelLockExpiration")
				.where("channel_id", "=", channel.id)
				.execute();
			return;
		}

		await database
			.insertInto("ChannelLockExpiration")
			.values({ channel_id: channel.id, guild_id: channel.guildId, expires_at: expiresAt })
			.onConflict(conflict =>
				conflict.column("channel_id").doUpdateSet({ expires_at: expiresAt })
			)
			.execute();
	}

	/**
	 * Checks the reason against the guild's lock settings.
	 *
	 * @param data The moderator, reason, and configuration.
	 * @returns The rendered error, or null when the reason is acceptable.
	 */
	public static validateReason(data: LockInvocation): ResponseRenderResult | null {
		const variables = createExecutorMemberVariables(data.executor);

		if (data.reason && data.reason.length > MAX_REASON_LENGTH)
			return data.config.render("lock.reason_too_long", variables);

		if (!data.reason && data.config.data.lockdown.enforce_reason)
			return data.config.render("lock.reason_required", variables);

		return null;
	}

	/**
	 * Creates the variables describing one locked or unlocked channel.
	 *
	 * @param channel The channel being changed.
	 * @param data The moderator and reason.
	 * @returns The response variables.
	 */
	public static channelVariables(
		channel: LockableChannel,
		data: LockInvocation
	): ChannelLockVariables {
		return {
			...createExecutorMemberVariables(data.executor),
			channel_id: channel.id,
			channel_mention: `<#${channel.id}>`,
			lock_reason: data.reason,
			lock_expires_timestamp: Lock.timestamp(data.expiresAt)
		};
	}

	/**
	 * Converts a lock's end into the timestamp shown in responses.
	 *
	 * @param expiresAt When the lock ends, or null when it lasts until it is removed.
	 * @returns The Unix timestamp in seconds, or null.
	 */
	public static timestamp(expiresAt: Date | null): number | null {
		return expiresAt ? Math.floor(expiresAt.getTime() / 1_000) : null;
	}

	/**
	 * Posts a lock notification in a channel that accepts messages.
	 *
	 * @param channel The channel to notify.
	 * @param response The rendered notification, which servers can disable.
	 * @returns A promise that resolves once the notification is sent or skipped.
	 */
	public static async notify(
		channel: LockableChannel,
		response: ResponseRenderResult
	): Promise<void> {
		if (response.status !== "ready" || !channel.isTextBased()) return;

		await client.createChannelMessage(channel.id, response.body).catch((error: unknown) => {
			captureError(error, "Could not send the lock notification.", {
				guild_id: channel.guildId,
				channel_id: channel.id
			});
		});
	}

	/**
	 * Sets a channel's permission overwrites in one request, keeping every overwrite that isn't
	 * changing.
	 *
	 * @param channel The channel to edit.
	 * @param changes The role overwrites to write or remove.
	 * @param reason The audit log reason.
	 * @returns A promise that resolves once Discord accepts the overwrites.
	 * @throws The REST error when Discord rejects the edit.
	 */
	public static async writeOverwrites(
		channel: LockableChannel,
		changes: readonly OverwriteChange[],
		reason: string
	): Promise<void> {
		const changed = new Set(changes.map(change => change.roleId));
		const overwrites = [...channel.permissionOverwrites.values()]
			.filter(overwrite => !changed.has(overwrite.id))
			.map(overwrite => ({
				id: overwrite.id,
				type: overwrite.type,
				allow: overwrite.allow.bitField.toString(),
				deny: overwrite.deny.bitField.toString()
			}));

		for (const change of changes) {
			if (change.isRemoved) continue;

			overwrites.push({
				id: change.roleId,
				type: OverwriteType.Role,
				allow: change.allow.toString(),
				deny: change.deny.toString()
			});
		}

		await client.editChannel(channel.id, { permission_overwrites: overwrites }, { reason });
	}

	/**
	 * Reads the stored lock state of each role in a channel.
	 *
	 * @param channelId The channel to read.
	 * @returns The stored state keyed by role ID.
	 */
	public static async getStoredLocks(channelId: Snowflake): Promise<Map<Snowflake, StoredLock>> {
		const rows = await database
			.selectFrom("ChannelLock")
			.select(["role_id", "denied", "allowed", "created"])
			.where("channel_id", "=", channelId)
			.execute();

		return new Map(
			rows.map(row => [
				row.role_id,
				{
					denied: BigInt(row.denied),
					allowed: BigInt(row.allowed),
					isCreated: row.created
				}
			])
		);
	}

	/**
	 * Deletes the stored lock state of a channel, or of some of its roles.
	 *
	 * @remarks Forgetting every role also clears the channel's unlock schedule.
	 * @param channelId The channel that owns the state.
	 * @param roleIds The roles whose state is deleted, or every role when omitted.
	 * @returns A promise that resolves once the state is deleted.
	 */
	public static async forgetLocks(
		channelId: Snowflake,
		roleIds?: readonly Snowflake[]
	): Promise<void> {
		if (roleIds) {
			await database
				.deleteFrom("ChannelLock")
				.where("channel_id", "=", channelId)
				.where("role_id", "in", roleIds)
				.execute();
			return;
		}

		await Promise.all([
			database.deleteFrom("ChannelLock").where("channel_id", "=", channelId).execute(),
			database
				.deleteFrom("ChannelLockExpiration")
				.where("channel_id", "=", channelId)
				.execute()
		]);
	}

	/**
	 * Drops configured roles that no longer exist, so a deleted role doesn't fail every lock.
	 *
	 * @param guildId The guild that owns the roles.
	 * @param roleIds The configured roles.
	 * @returns The roles that still exist, or every role when the guild's roles are not cached.
	 */
	public static existingRoles(guildId: Snowflake, roleIds: readonly Snowflake[]): Snowflake[] {
		const roles = new Set(client.state.getGuildRoles(guildId).map(role => role.id));
		if (!roles.size) return [...roleIds];

		return roleIds.filter(roleId => roleId === guildId || roles.has(roleId));
	}

	/**
	 * Finds the first required permission that is missing.
	 *
	 * @param current The permissions held.
	 * @param required The permissions needed.
	 * @returns The missing permission's display name, or null when none is missing.
	 */
	public static missingPermission(current: bigint, required: bigint): string | null {
		for (const [name, bit] of Object.entries(PermissionFlagsBits) as [
			keyof typeof PermissionFlagsBits,
			bigint
		][]) {
			if ((required & bit) === 0n || (current & bit) === bit) continue;

			return PERMISSION_DISPLAY_NAMES[name] ?? name.replace(/([a-z])([A-Z])/g, "$1 $2");
		}

		return null;
	}

	/**
	 * Formats the audit log reason for a lock or unlock.
	 *
	 * @param action Whether the channel was locked or unlocked.
	 * @param executor The member who requested the change.
	 * @param reason The reason given by the moderator.
	 * @returns The reason, truncated to Discord's audit log limit.
	 */
	public static auditLogReason(
		action: "Locked" | "Unlocked",
		executor: Member,
		reason: string | null
	): string {
		return truncate(
			`${action} by @${executor.user.username} (${executor.id}) - ${reason ?? "No reason provided."}`,
			512
		);
	}

	/**
	 * Combines configured permission names into one permission value.
	 *
	 * @param names The permission names from the guild configuration.
	 * @returns The combined permission bits.
	 */
	private static _resolvePermissions(names: readonly LockPermission[]): bigint {
		return names.reduce((bits, name) => bits | PermissionFlagsBits[name], 0n);
	}

	/**
	 * Checks whether Repaint keeps the permissions it needs to unlock a channel after a lock.
	 *
	 * @param channel The channel being locked.
	 * @param botMember Repaint's member in the channel's guild.
	 * @param changes The overwrites the lock will write.
	 * @param permissions The permissions the lock denies.
	 * @returns Whether Repaint can still change the channel's overwrites once it is locked.
	 */
	private static _keepsAccess(
		channel: LockableChannel,
		botMember: Member,
		changes: readonly OverwriteChange[],
		permissions: bigint
	): boolean {
		const overwrites = new Map<Snowflake, PermissionOverwrite>(channel.permissionOverwrites);

		for (const change of changes) {
			overwrites.set(change.roleId, {
				id: change.roleId,
				type: OverwriteType.Role,
				allow: new PermissionsBitField(change.allow),
				deny: new PermissionsBitField(change.deny)
			});
		}

		return resolveChannelPermissions(client, channel.guildId, overwrites, botMember).has(
			REQUIRED_BOT_PERMISSIONS | permissions
		);
	}
}
