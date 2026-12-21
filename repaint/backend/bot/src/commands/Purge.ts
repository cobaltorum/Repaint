import {
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	ButtonStyle,
	ChannelType,
	ComponentType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import {
	createExecutorMemberVariables,
	ResponseRenderResult,
	withControlRows
} from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";
import { DiscordSnowflake } from "@sapphire/snowflake";
import { deletePurgeMessages, isBulkDeletable, PurgeResult } from "@lib/MessagePurge.js";
import { Message as StoredMessage } from "@lib/MessageStore.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { MessageManager } from "@lib/Messages.js";
import { Logging } from "@lib/Logging.js";
import { TranscriptManager } from "@lib/Transcripts.js";
import { BotErrorManager } from "@lib/BotErrors.js";

const MAX_PURGE_COUNT = 1_000;

// The most messages one message store search returns.
const STORE_PAGE_SIZE = 1_000;

// How far back a server-wide purge looks: Discord's fourteen days, less a minute so a message
// doesn't age out between being found and deleted.
const SERVER_PURGE_WINDOW_MS = 14 * 24 * 60 * 60 * 1_000 - 60_000;

const REQUIRED_PERMISSIONS =
	PermissionFlagsBits.ViewChannel |
	PermissionFlagsBits.ReadMessageHistory |
	PermissionFlagsBits.ManageMessages;

interface PurgeExecutionData {
	/**
	 * The maximum number of matching messages to delete.
	 */
	readonly count: number;

	/**
	 * The message channel selected by the command.
	 */
	readonly channelId: string;

	/**
	 * The selected author, or null to include every author.
	 */
	readonly userId: string | null;

	/**
	 * The invoking message or interaction snowflake, used as a fixed history boundary.
	 */
	readonly beforeId: string;

	/**
	 * The message to purge from, with those after it, or nothing to purge the latest.
	 */
	readonly fromId?: string;

	/**
	 * The member issuing the purge.
	 */
	readonly executor: Member;

	/**
	 * The guild settings used for permissions, responses, and transcripts.
	 */
	readonly config: GuildConfig;
}

/**
 * A purge of a message and everything after it, or only what its author sent.
 */
type PurgeFromData = Omit<PurgeExecutionData, "count" | "fromId"> & {
	readonly fromId: string;
};

/**
 * A purge of one user's messages across every channel.
 */
type ServerPurgeData = Omit<PurgeExecutionData, "channelId" | "fromId" | "userId"> & {
	readonly userId: string;
};

export default class Purge extends Command {
	/**
	 * Prevents overlapping command purges in the same channel.
	 */
	private static readonly _activeChannels = new Set<string>();

	/**
	 * Prevents overlapping server-wide purges in the same guild.
	 */
	private static readonly _activeGuilds = new Set<string>();

	public constructor() {
		super({
			name: "purge",
			examples: ["25", "50 --user @member --channel #general", "500 --user @member"],
			description:
				"Delete up to 1,000 messages. With a user and no channel, it deletes theirs in every channel.",
			flags: [
				{ keys: ["user", "u"], parseValue: true },
				{ keys: ["channel", "c"], parseValue: true }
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
			default_member_permissions: PermissionFlagsBits.ManageMessages.toString(),
			options: [
				{
					name: "count",
					description: "The number of matching messages to delete, from 1 to 1,000.",
					type: ApplicationCommandOptionType.Integer,
					required: true,
					min_value: 1,
					max_value: MAX_PURGE_COUNT
				},
				{
					name: "user",
					description:
						"Only delete messages from this user, in every channel unless one is chosen.",
					type: ApplicationCommandOptionType.User
				},
				{
					name: "channel",
					description:
						"The channel to purge. Defaults to this channel, or every channel with a user.",
					type: ApplicationCommandOptionType.Channel,
					channel_types: [
						ChannelType.GuildText,
						ChannelType.GuildAnnouncement,
						ChannelType.AnnouncementThread,
						ChannelType.PublicThread,
						ChannelType.PrivateThread
					]
				}
			]
		};
	}

	public executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> | ResponseRenderResult {
		const count = interaction.options.getInteger("count")!;
		const userId = interaction.options.getUser("user")?.id ?? null;
		const chosenId = interaction.options.getChannel("channel")?.id ?? null;

		if (userId && !chosenId)
			return Purge._executeServer({
				count,
				userId,
				beforeId: interaction.id,
				executor: interaction.member,
				config
			});

		const channelId = chosenId ?? interaction.channelId;
		if (!channelId) return config.render("purge.invalid_channel", {});

		return Purge._execute({
			count,
			userId,
			channelId,
			beforeId: interaction.id,
			executor: interaction.member,
			config
		});
	}

	public executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult> | ResponseRenderResult {
		const count = args.getNumber();

		if (
			count === null ||
			!Number.isSafeInteger(count) ||
			count < 1 ||
			count > MAX_PURGE_COUNT
		) {
			return config.render("purge.invalid_count", {});
		}

		const rawUser = args.getOption("user", "u");
		const userId = rawUser === null ? null : Args.parseUserId(rawUser);

		if (rawUser !== null && !userId) return config.render("purge.invalid_user", {});

		const rawChannel = args.getOption("channel", "c");
		const channelId =
			rawChannel === null ? message.channelId : Args.parseChannelId(rawChannel);
		if (!channelId) return config.render("purge.invalid_channel", {});

		if (!args.finished) return config.render("purge.invalid_arguments", {});

		if (userId && rawChannel === null)
			return Purge._executeServer({
				count,
				userId,
				beforeId: message.id,
				executor: message.member!,
				config
			});

		return Purge._execute({
			count,
			userId,
			channelId,
			beforeId: message.id,
			executor: message.member!,
			config
		});
	}

	/**
	 * Asks to confirm deleting a message and those after it.
	 *
	 * @param data The message, its channel, the command that asked, who ran it, and the config.
	 * @returns The confirmation, or why nothing can be deleted.
	 */
	public static async promptFrom(data: PurgeFromData): Promise<ResponseRenderResult> {
		const { config, channelId, fromId, beforeId, userId } = data;
		const purge = { ...data, count: MAX_PURGE_COUNT };

		const prepared = await this._prepare(purge);
		if (prepared.refusal) return prepared.refusal;

		const { variables } = prepared;
		if (!isBulkDeletable(fromId)) return config.render("purge.no_matches", variables);

		const selection = await this._readSelection(purge);
		if (!selection) return config.render("purge.history_failed", variables);
		if (!selection.messages.length) return config.render("purge.no_matches", variables);

		const response = config.render("purge.from_confirm", {
			...variables,
			purge_scanned: selection.messages.length,
			purge_selected: selection.messages.length,
			purge_is_full: selection.hasMore,
			message_url: `https://discord.com/channels/${config.id}/${channelId}/${fromId}`
		});
		if (response.status !== "ready") return response;

		const customId = `${fromId}:${beforeId}${userId ? `:${userId}` : ""}`;
		const body = withControlRows(response.body, [
			{
				type: ComponentType.ActionRow,
				components: [
					{
						type: ComponentType.Button,
						style: ButtonStyle.Danger,
						label: "Delete",
						custom_id: `purge-from:confirm:${customId}`
					},
					{
						type: ComponentType.Button,
						style: ButtonStyle.Secondary,
						label: "Cancel",
						custom_id: `purge-from:cancel:${customId}`
					}
				]
			}
		]);

		return { ...response, body };
	}

	/**
	 * Deletes a message and those after it, up to when the confirmation was asked for.
	 *
	 * @param data The same as {@link Purge.promptFrom} was given.
	 * @returns The outcome.
	 */
	public static purgeFrom(data: PurgeFromData): Promise<ResponseRenderResult> {
		return this._execute({ ...data, count: MAX_PURGE_COUNT });
	}

	/**
	 * Checks a purge's count and channel, and what the moderator and Repaint may do there.
	 *
	 * @param data The purge.
	 * @returns The channel and the variables of the purge's responses, or the refusal.
	 */
	private static async _prepare(data: PurgeExecutionData) {
		const { config, executor } = data;

		if (!Number.isSafeInteger(data.count) || data.count < 1 || data.count > MAX_PURGE_COUNT) {
			return { refusal: config.render("purge.invalid_count", {}) };
		}

		const channel = await client.fetchChannel(data.channelId).catch(() => null);
		if (!channel?.isGuildBased() || channel.guildId !== config.id || !channel.isTextBased()) {
			return { refusal: config.render("purge.invalid_channel", {}) };
		}

		const variables = {
			...createExecutorMemberVariables(executor),
			channel_id: channel.id,
			channel_mention: `<#${channel.id}>`,
			user_id: data.userId,
			user_mention: data.userId ? `<@${data.userId}>` : null,
			purge_requested: data.count,
			purge_scanned: 0
		};

		if (!channel.permissionsFor(executor).has(REQUIRED_PERMISSIONS)) {
			return { refusal: config.render("purge.permission_denied", variables) };
		}

		const bot = await client.fetchGuildMember(config.id, client.user.id).catch(() => null);
		if (!bot || !channel.permissionsFor(bot).has(REQUIRED_PERMISSIONS)) {
			return { refusal: config.render("purge.bot_permission_denied", variables) };
		}

		return { channel, variables };
	}

	/**
	 * Checks the selected channel, captures matching messages, and deletes the fixed selection.
	 *
	 * @param data - The requested count, filters, invoking member, and guild settings.
	 * @returns The customizable outcome, including a transcript when available.
	 */
	private static async _execute(data: PurgeExecutionData): Promise<ResponseRenderResult> {
		const { config, executor } = data;

		const prepared = await this._prepare(data);
		if (prepared.refusal) return prepared.refusal;

		const { channel, variables } = prepared;

		if (this._activeChannels.has(channel.id)) return config.render("purge.busy", variables);

		this._activeChannels.add(channel.id);

		try {
			const selection = await this._readSelection(data);
			if (!selection) return config.render("purge.history_failed", variables);

			variables.purge_scanned = selection.messages.length;
			if (!selection.messages.length) return config.render("purge.no_matches", variables);

			const purge = await deletePurgeMessages({
				guildId: config.id,
				channelId: channel.id,
				messageIds: selection.messages.map(message => message.id),
				messages: selection.messages,
				requested: data.count,
				reason: `Purge issued by @${executor.user.username} (${executor.id})`,
				actorId: executor.id
			}).catch(error => {
				captureError(error, "Bulk-delete messages during a purge.", {
					guildId: config.id,
					channelId: channel.id,
					commandName: "purge"
				});

				return null;
			});
			if (!purge) return config.render("purge.failed", variables);

			let transcriptFailed = false;

			const transcriptUrl = await TranscriptManager.create({
				config,
				channelId: channel.id,
				title: "Message purge",
				messages: purge.messages
			}).catch(error => {
				transcriptFailed = true;

				if (error instanceof RangeError) {
					BotErrorManager.record({
						code: "transcript_limit",
						guildId: config.id,
						channelId: channel.id,
						operation: "Create a purge transcript."
					});
				} else {
					captureError(error, "Create a purge transcript.", {
						guildId: config.id,
						channelId: channel.id
					});
				}

				return null;
			});

			await Logging.purge({ config, channelId: channel.id, purge, transcriptUrl }).catch(
				error => {
					captureError(error, "Log a completed purge.", {
						guildId: config.id,
						channelId: channel.id
					});
				}
			);

			return config.render("purge.done", {
				...variables,
				purge_deleted: purge.deleted,
				purge_failed: purge.failed,
				transcript_url: transcriptUrl,
				transcript_failed: transcriptFailed
			});
		} finally {
			this._activeChannels.delete(channel.id);
		}
	}

	/**
	 * Deletes one user's newest messages across every channel, each channel's in its own bulk
	 * deletes. Channels where the moderator or Repaint can't manage messages, or that are being
	 * purged already, are skipped.
	 *
	 * @param data The purge: how many, whose, and who asked.
	 * @returns The customizable outcome, with one transcript for every channel.
	 */
	private static async _executeServer(data: ServerPurgeData): Promise<ResponseRenderResult> {
		const { config, executor, userId } = data;

		if (!Number.isSafeInteger(data.count) || data.count < 1 || data.count > MAX_PURGE_COUNT)
			return config.render("purge.invalid_count", {});

		const variables = {
			...createExecutorMemberVariables(executor),
			user_id: userId,
			user_mention: `<@${userId}>`,
			purge_requested: data.count,
			purge_scanned: 0
		};

		if (this._activeGuilds.has(config.id))
			return config.render("purge.server_busy", variables);

		this._activeGuilds.add(config.id);
		const lockedChannels: string[] = [];

		try {
			const selected = await this._selectServerMessages(data).catch(error => {
				captureError(error, "Read message history for a server-wide purge.", {
					guildId: config.id,
					commandName: "purge"
				});

				return null;
			});
			if (!selected) return config.render("purge.server_history_failed", variables);

			variables.purge_scanned = selected.length;
			if (!selected.length) return config.render("purge.server_no_matches", variables);

			const byChannel = Map.groupBy(selected, message => message.channel_id);
			const bot = await client
				.fetchGuildMember(config.id, client.user.id)
				.catch(() => null);
			const purges: { channelId: string; purge: PurgeResult }[] = [];
			let skippedChannels = 0;
			let skippedMessages = 0;

			for (const [channelId, messages] of byChannel) {
				const channel = await client.fetchChannel(channelId).catch(() => null);
				const canPurge =
					bot !== null &&
					channel?.isGuildBased() === true &&
					channel.guildId === config.id &&
					channel.isTextBased() &&
					channel.permissionsFor(executor).has(REQUIRED_PERMISSIONS) &&
					channel.permissionsFor(bot).has(REQUIRED_PERMISSIONS) &&
					!this._activeChannels.has(channelId);

				if (!canPurge) {
					skippedChannels++;
					skippedMessages += messages.length;
					continue;
				}

				this._activeChannels.add(channelId);
				lockedChannels.push(channelId);

				const purge = await deletePurgeMessages({
					guildId: config.id,
					channelId,
					messageIds: messages.map(message => message.id),
					messages,
					requested: messages.length,
					reason: `Purge issued by @${executor.user.username} (${executor.id})`,
					actorId: executor.id
				}).catch(error => {
					captureError(error, "Bulk-delete messages during a server-wide purge.", {
						guildId: config.id,
						channelId,
						commandName: "purge"
					});

					return null;
				});

				if (purge) purges.push({ channelId, purge });
				else skippedMessages += messages.length;
			}

			const deleted = purges.flatMap(({ purge }) => purge.messages);
			let transcriptFailed = false;

			// One transcript for every channel; it groups the messages by channel.
			const transcriptUrl = await TranscriptManager.create({
				config,
				channelId: null,
				title: "Message purge",
				messages: deleted.toSorted((left, right) =>
					BigInt(left.id) < BigInt(right.id) ? -1 : 1
				)
			}).catch(error => {
				transcriptFailed = true;

				if (error instanceof RangeError) {
					BotErrorManager.record({
						code: "transcript_limit",
						guildId: config.id,
						operation: "Create a server-wide purge transcript."
					});
				} else {
					captureError(error, "Create a server-wide purge transcript.", {
						guildId: config.id
					});
				}

				return null;
			});

			for (const { channelId, purge } of purges)
				await Logging.purge({ config, channelId, purge, transcriptUrl }).catch(
					error => {
						captureError(error, "Log a completed server-wide purge.", {
							guildId: config.id,
							channelId
						});
					}
				);

			return config.render("purge.server_done", {
				...variables,
				purge_deleted: purges.reduce((total, { purge }) => total + purge.deleted, 0),
				purge_failed:
					purges.reduce((total, { purge }) => total + purge.failed, 0) +
					skippedMessages,
				purge_channels: purges.filter(({ purge }) => purge.deleted > 0).length,
				purge_skipped_channels: skippedChannels,
				transcript_url: transcriptUrl,
				transcript_failed: transcriptFailed
			});
		} finally {
			for (const channelId of lockedChannels) this._activeChannels.delete(channelId);
			this._activeGuilds.delete(config.id);
		}
	}

	/**
	 * Selects a user's newest messages across every channel from the message store, newest first,
	 * leaving out deleted ones and any too old to bulk-delete.
	 *
	 * @param data The purge.
	 * @returns Up to `data.count` messages.
	 */
	private static async _selectServerMessages(data: ServerPurgeData): Promise<StoredMessage[]> {
		const afterId = DiscordSnowflake.generate({
			timestamp: Date.now() - SERVER_PURGE_WINDOW_MS
		}).toString();
		const selected: StoredMessage[] = [];
		let beforeId = data.beforeId;

		while (selected.length < data.count) {
			const page = await MessageManager.searchByAuthor({
				guildId: data.config.id,
				authorIds: [data.userId],
				channelIds: [],
				beforeId,
				afterId,
				limit: STORE_PAGE_SIZE
			});

			selected.push(
				...page.filter(message => !message.deleted && isBulkDeletable(message.id))
			);

			// shortcut: a page cut short by the store's age filter ends the search early; fine while
			// the window above is shorter than message retention.
			if (page.length < STORE_PAGE_SIZE) break;
			beforeId = page.at(-1)!.id;
		}

		return selected.slice(0, data.count);
	}

	/**
	 * Selects a purge's messages, reporting a history that can't be read.
	 *
	 * @param data The purge.
	 * @returns The selection, or null when the history couldn't be read.
	 */
	private static _readSelection(data: PurgeExecutionData) {
		return this._selectMessages(data).catch(error => {
			captureError(error, "Read message history for a purge.", {
				guildId: data.config.id,
				channelId: data.channelId,
				commandName: "purge"
			});

			return null;
		});
	}

	/**
	 * Selects a purge's messages from the message store, so reading them never waits on Discord's
	 * rate limits. Messages that aren't stored stay.
	 *
	 * @param data The purge.
	 * @returns The selected messages, and whether there are more.
	 */
	private static async _selectMessages(
		data: PurgeExecutionData
	): Promise<{ messages: StoredMessage[]; hasMore: boolean }> {
		const { channelId, config, count, fromId = null } = data;

		const messages = await MessageManager.searchChannel({
			guildId: config.id,
			channelId,
			authorId: data.userId,
			fromId,
			beforeId: data.beforeId,
			// One more than it deletes, to tell whether any are left.
			limit: count + 1
		});

		// A server whose storage is full may not have the chosen message itself.
		if (fromId && messages[0]?.id !== fromId) {
			const message = await client
				.fetchChannelMessage(channelId, fromId)
				.catch(() => null);
			if (message) messages.unshift(MessageManager.serialize(message, config.id));
		}

		return {
			messages: messages.slice(0, count).filter(message => isBulkDeletable(message.id)),
			hasMore: messages.length > count || messages.length >= STORE_PAGE_SIZE
		};
	}
}
