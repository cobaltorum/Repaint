import {
	RESTPostAPIApplicationCommandsJSONBody,
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	Snowflake
} from "@discordjs/core";
import { ResponseRenderResult, createExecutorMemberVariables } from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage } from "@repaint/discord-core";
import {
	CommandReplier,
	InteractionReplier,
	MessageReplier
} from "@lib/custom-commands/Replies.js";
import { byExecutor, AuditLog } from "@lib/AuditLog.js";
import { captureError, getKnownChannelName } from "@lib/Utils.js";
import { client, database } from "@root/Runtime.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";
import Lock, { LockInvocation } from "@root/commands/Lock.js";
import Unlock from "@root/commands/Unlock.js";

/**
 * The lockdown subcommands, which double as the message command's first argument.
 */
const LOCKDOWN_ACTIONS = ["start", "end"] as const;

/**
 * The most channel mentions listed in a lockdown summary before the rest are counted.
 */
const MAX_LISTED_CHANNELS = 20;

/**
 * The reason recorded when a timed lockdown ends on its own.
 */
const EXPIRED_LOCKDOWN_REASON = "The lockdown expired.";

/**
 * How long a lockdown that couldn't be ended waits before it's tried again, in milliseconds.
 */
const EXPIRATION_RETRY_MS = 10 * 60_000;

/**
 * How one lockdown invocation runs.
 */
interface LockdownOptions {
	/**
	 * Whether to start or end the lockdown.
	 */
	readonly action: "start" | "end";

	/**
	 * The channel the command was used in.
	 */
	readonly startingChannelId: Snowflake;

	/**
	 * Whether to skip the notification in each changed channel.
	 */
	readonly isSilent: boolean;

	/**
	 * Whether to skip the announcement in the channel the command was used in.
	 */
	readonly isAnnouncementSilent: boolean;
}

export default class Lockdown extends Command {
	/**
	 * Guilds with a lockdown in progress, so two cannot overlap.
	 */
	private static readonly _activeLockdowns = new Set<Snowflake>();

	public constructor() {
		super({
			name: "lockdown",
			category: "Moderation",
			examples: ["start Raid in progress", "start 2h Raid in progress", "end --silent"],
			description: "Lock or unlock every channel configured for lockdown at once.",
			flags: [
				{ keys: ["silent", "s"], parseValue: false },
				{ keys: ["silent-announcement", "sa"], parseValue: false }
			]
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			description: this.description,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ManageChannels.toString(),
			options: LOCKDOWN_ACTIONS.map(action => ({
				name: action,
				description:
					action === "start"
						? "Lock every channel configured for lockdown."
						: "Unlock every channel configured for lockdown.",
				type: ApplicationCommandOptionType.Subcommand,
				options: [
					...(action === "start"
						? [
								{
									name: "duration",
									description:
										"How long the lockdown lasts, such as 30m or 2h. Lasts until ended by default.",
									type: ApplicationCommandOptionType.String as const,
									max_length: 32
								}
							]
						: []),
					{
						name: "reason",
						description: `The reason for ${action === "start" ? "starting" : "ending"} the lockdown.`,
						type: ApplicationCommandOptionType.String,
						max_length: 1_024
					},
					{
						name: "silent",
						description: "Don't post a notification in each channel.",
						type: ApplicationCommandOptionType.Boolean
					},
					{
						name: "silent-announcement",
						description: "Don't post the announcement in this channel.",
						type: ApplicationCommandOptionType.Boolean
					}
				]
			}))
		};
	}

	public executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const action = interaction.options.getSubcommand() === "end" ? "end" : "start";

		return this._execute(
			{
				action,
				startingChannelId: interaction.channelId!,
				isSilent: interaction.options.getBoolean("silent") ?? false,
				isAnnouncementSilent:
					interaction.options.getBoolean("silent-announcement") ?? false
			},
			action === "start" ? interaction.options.getString("duration") : null,
			{
				reason: interaction.options.getString("reason"),
				executor: interaction.member,
				config
			},
			new InteractionReplier({ interaction, config, commandName: this.name })
		);
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const action = args.getString()?.toLowerCase();

		if (action !== "start" && action !== "end") return null; // Unknown subcommands are ignored.

		return this._execute(
			{
				action,
				startingChannelId: message.channelId,
				isSilent: args.hasFlag("silent", "s"),
				isAnnouncementSilent: args.hasFlag("silent-announcement", "sa")
			},
			action === "start" ? args.getDuration() : null,
			{
				reason: args.restString(),
				executor: message.member!,
				config
			},
			new MessageReplier({ message, config, commandName: this.name })
		);
	}

	/**
	 * Parses the lockdown's duration, then runs it.
	 *
	 * @param options Whether to start or end the lockdown, where it started, and what to post.
	 * @param duration How long the lockdown lasts, or null when it lasts until it is ended.
	 * @param invocation The moderator, reason, and configuration.
	 * @param replier Sends the starting message and the summary to the moderator.
	 * @returns The rendered error when the lockdown cannot run, or null once the replies are sent.
	 */
	private _execute(
		options: LockdownOptions,
		duration: string | null,
		invocation: Omit<LockInvocation, "expiresAt">,
		replier: CommandReplier
	): Promise<ResponseRenderResult | null> {
		const notConfigured = Lockdown._notConfigured(options, invocation);
		if (notConfigured) return Promise.resolve(notConfigured);

		const expiration = Lock.parseExpiration(duration);

		if (!expiration.isValid)
			return Promise.resolve(
				invocation.config.render(
					"lock.invalid_duration",
					createExecutorMemberVariables(invocation.executor)
				)
			);

		return Lockdown._run(
			options,
			{ ...invocation, expiresAt: expiration.expiresAt },
			replier
		);
	}

	/**
	 * Checks that the server has lockdown channels, before anything else about the lockdown.
	 *
	 * @param options Where the lockdown started.
	 * @param invocation The moderator, reason, and configuration.
	 * @returns The rendered error when no lockdown channels are set up, or null.
	 */
	private static _notConfigured(
		options: LockdownOptions,
		invocation: Omit<LockInvocation, "expiresAt">
	): ResponseRenderResult | null {
		const { config, executor } = invocation;

		if (config.data.lockdown.lockdown_channels.length) return null;

		return config.render("lockdown.not_configured", {
			...createExecutorMemberVariables(executor),
			starting_channel_id: options.startingChannelId,
			starting_channel_name: null,
			starting_channel_mention: `<#${options.startingChannelId}>`,
			lock_reason: invocation.reason,
			lock_expires_timestamp: null
		});
	}

	/**
	 * Starts a timed lockdown on Repaint's behalf, such as when a raid is detected.
	 *
	 * @param guildId The guild to lock down.
	 * @param startingChannelId The channel that receives the lockdown announcement.
	 * @param reason The reason shown in the notifications and the audit log.
	 * @param expiresAt When the lockdown ends.
	 * @returns A promise that resolves once the lockdown has started, or was skipped because
	 * another lockdown is in progress.
	 */
	public static async startAutomatic(
		guildId: Snowflake,
		startingChannelId: Snowflake,
		reason: string,
		expiresAt: Date
	): Promise<void> {
		if (Lockdown._activeLockdowns.has(guildId)) return;

		const [config, executor] = await Promise.all([
			ConfigManager.getGuildConfig(guildId),
			client.fetchGuildMember(guildId, client.user.id)
		]);

		await Lockdown._run(
			{ action: "start", startingChannelId, isSilent: false, isAnnouncementSilent: false },
			{ executor, config, reason, expiresAt },
			null
		);
	}

	/**
	 * Ends the timed lockdowns that are due in guilds this process serves.
	 *
	 * @remarks Each schedule is claimed before the lockdown ends, so two ticks cannot end the
	 * same lockdown. A lockdown already in progress is left for the next tick.
	 * @returns A promise that resolves once the due lockdowns are handled.
	 */
	public static async processExpirations(): Promise<void> {
		const due = await database
			.selectFrom("LockdownExpiration")
			.selectAll()
			.where("expires_at", "<=", new Date())
			.execute();

		for (const expiration of due) {
			const guildId = expiration.guild_id;

			if (!client.state.guilds.get(guildId) || Lockdown._activeLockdowns.has(guildId))
				continue;

			const claimed = await database
				.deleteFrom("LockdownExpiration")
				.where("guild_id", "=", guildId)
				.where("expires_at", "<=", new Date())
				.returning("guild_id")
				.executeTakeFirst();

			if (!claimed) continue;

			try {
				const [config, executor] = await Promise.all([
					ConfigManager.getGuildConfig(guildId),
					client.fetchGuildMember(guildId, client.user.id)
				]);

				await Lockdown._run(
					{
						action: "end",
						startingChannelId: expiration.starting_channel_id,
						isSilent: false,
						isAnnouncementSilent: false
					},
					{ executor, config, reason: EXPIRED_LOCKDOWN_REASON, expiresAt: null },
					null
				);
			} catch (error) {
				captureError(error, "Could not end a lockdown that expired.", {
					guild_id: guildId
				});

				// shortcut: retried every 10 minutes with no limit; give up after a day if it gets noisy.
				// A lockdown started since keeps its own end.
				await database
					.insertInto("LockdownExpiration")
					.values({
						guild_id: guildId,
						starting_channel_id: expiration.starting_channel_id,
						expires_at: new Date(Date.now() + EXPIRATION_RETRY_MS)
					})
					.onConflict(conflict => conflict.column("guild_id").doNothing())
					.execute();
			}
		}
	}

	/**
	 * Locks or unlocks every configured lockdown channel, notifies each changed channel except
	 * the one the lockdown started from, and announces the lockdown in that channel.
	 *
	 * @remarks Once the checks pass, the starting message is sent as the reply and the summary
	 * as a follow-up, so the command answers before the channels are changed.
	 * @param options Whether to start or end the lockdown, where it started, and what to post.
	 * @param data The moderator, reason, configuration, and when the lockdown ends.
	 * @param replier Sends the starting message and the summary to the moderator, or null when
	 * a timed lockdown ends on its own.
	 * @returns The rendered error when the lockdown cannot run, or null once it has run.
	 */
	private static async _run(
		options: LockdownOptions,
		data: LockInvocation,
		replier: CommandReplier | null
	): Promise<ResponseRenderResult | null> {
		const notConfigured = Lockdown._notConfigured(options, data);
		if (notConfigured) return notConfigured;

		const { action, startingChannelId, isSilent } = options;
		const { executor, config } = data;
		const startingChannel = await client.fetchChannel(startingChannelId).catch(() => null);
		const startingVariables = {
			starting_channel_id: startingChannelId,
			starting_channel_name:
				startingChannel && "name" in startingChannel
					? getKnownChannelName(startingChannel)
					: null,
			starting_channel_mention: `<#${startingChannelId}>`
		};
		const variables = {
			...createExecutorMemberVariables(executor),
			...startingVariables,
			lock_reason: data.reason,
			lock_expires_timestamp: Lock.timestamp(data.expiresAt)
		};
		const invalid = Lock.validateReason(data);

		if (invalid) return invalid;

		const channelIds = config.data.lockdown.lockdown_channels;

		if (Lockdown._activeLockdowns.has(executor.guildId))
			return config.render("lockdown.busy", variables);

		Lockdown._activeLockdowns.add(executor.guildId);

		const changed: Snowflake[] = [];
		const skipped: Snowflake[] = [];
		const failed: Snowflake[] = [];
		// What stopped each failed channel, as the Error Log's codes have it.
		const faults = new Map<Snowflake, "50001" | "50013">();

		try {
			const starting = config.render(
				action === "start" ? "lockdown.starting" : "lockdown.ending",
				variables
			);

			if (replier && starting.status === "ready")
				await replier.send(starting.body, { ephemeral: null, type: "normal" });

			for (const channelId of channelIds) {
				const channel = await Lock.fetchLockableChannel(executor.guildId, channelId);

				if (!channel) {
					failed.push(channelId);
					faults.set(channelId, "50001");
					continue;
				}

				const lockOptions = Lock.lockOptions(channel, data);
				const result =
					action === "start"
						? await Lock.lockChannel(lockOptions)
						: await Unlock.unlockChannel(lockOptions);

				if (result.status === "locked" || result.status === "unlocked") {
					changed.push(channelId);

					if (isSilent || channel.id === startingChannelId) continue;

					await Lock.notify(
						channel,
						config.render(
							action === "start"
								? "lockdown.start_notification"
								: "lockdown.end_notification",
							{ ...Lock.channelVariables(channel, data), ...startingVariables }
						)
					);
				} else if (
					result.status === "already_locked" ||
					result.status === "not_locked"
				) {
					skipped.push(channelId);
				} else {
					failed.push(channelId);
					faults.set(
						channelId,
						result.status === "bot_permission" &&
							result.permission === "View Channel"
							? "50001"
							: "50013"
					);
				}
			}

			// Nobody sees the summary when a lockdown ends on its own, so the Error Log is told
			// which channels are still locked. They aren't retried, since a retry could unlock a
			// channel during a later lockdown.
			if (action === "end" && !replier)
				for (const channelId of failed)
					if ((await Lock.getStoredLocks(channelId)).size)
						BotErrorManager.record({
							code: faults.get(channelId) ?? "50013",
							guildId: executor.guildId,
							channelId,
							operation:
								"Unlock a channel when a timed lockdown ended. Check Repaint's access and permissions there, then unlock it."
						});

			await Lockdown._setExpiration(
				executor.guildId,
				startingChannelId,
				action === "start" ? data.expiresAt : null
			);
		} finally {
			Lockdown._activeLockdowns.delete(executor.guildId);
		}

		if (changed.length)
			AuditLog.record({
				guildId: executor.guildId,
				action: action === "start" ? "lockdown_started" : "lockdown_ended",
				actor: byExecutor(executor.id, client.user.id),
				channelId: startingChannelId,
				reason: data.reason,
				count: changed.length,
				until: action === "start" ? data.expiresAt : null
			});

		const resultVariables = {
			...variables,
			lockdown_total: channelIds.length,
			lockdown_changed: changed.length,
			lockdown_skipped: Lockdown._formatChannels(skipped),
			lockdown_failed: Lockdown._formatChannels(failed)
		};

		if (changed.length && !options.isAnnouncementSilent && startingChannel?.isTextBased()) {
			const announcement = config.render(
				action === "start"
					? "lockdown.start_announcement"
					: "lockdown.end_announcement",
				resultVariables
			);

			if (announcement.status === "ready") {
				await client
					.createChannelMessage(startingChannelId, announcement.body)
					.catch((error: unknown) => {
						captureError(error, "Could not send the lockdown announcement.", {
							guild_id: executor.guildId,
							channel_id: startingChannelId
						});
					});
			}
		}

		if (!replier) return null;

		const summary = config.render(
			action === "start" ? "lockdown.started" : "lockdown.ended",
			resultVariables
		);

		if (summary.status === "ready")
			await replier.send(summary.body, { ephemeral: null, type: "normal" });

		// Answers or removes the deferred reply when neither message was sent.
		await replier.finish(() => summary);

		return null;
	}

	/**
	 * Schedules a lockdown to end on its own, or clears its schedule.
	 *
	 * @param guildId The guild in lockdown.
	 * @param startingChannelId The channel the lockdown was started from.
	 * @param expiresAt When the lockdown ends, or null to clear the schedule.
	 * @returns A promise that resolves once the schedule is stored.
	 */
	private static async _setExpiration(
		guildId: Snowflake,
		startingChannelId: Snowflake,
		expiresAt: Date | null
	): Promise<void> {
		if (!expiresAt) {
			await database
				.deleteFrom("LockdownExpiration")
				.where("guild_id", "=", guildId)
				.execute();
			return;
		}

		await database
			.insertInto("LockdownExpiration")
			.values({
				guild_id: guildId,
				starting_channel_id: startingChannelId,
				expires_at: expiresAt
			})
			.onConflict(conflict =>
				conflict.column("guild_id").doUpdateSet({
					starting_channel_id: startingChannelId,
					expires_at: expiresAt
				})
			)
			.execute();
	}

	/**
	 * Lists channels as mentions, counting the ones beyond the listed limit.
	 *
	 * @param channelIds The channels to list.
	 * @returns The mention list, or null when there are no channels.
	 */
	private static _formatChannels(channelIds: readonly Snowflake[]): string | null {
		if (!channelIds.length) return null;

		const listed = channelIds.slice(0, MAX_LISTED_CHANNELS).map(id => `<#${id}>`);
		const remaining = channelIds.length - listed.length;

		return remaining > 0 ? `${listed.join(", ")} and ${remaining} more` : listed.join(", ");
	}
}
