import {
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	ChannelType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { createExecutorMemberVariables, ResponseRenderResult } from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";
import { deletePurgeMessages, isBulkDeletable } from "@lib/MessagePurge.js";
import { Message as StoredMessage } from "@lib/MessageStore.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { MessageManager } from "@lib/Messages.js";
import { Logging } from "@lib/Logging.js";
import { TranscriptManager } from "@lib/Transcripts.js";
import { BotErrorManager } from "@lib/BotErrors.js";

const MAX_PURGE_COUNT = 100;
const HISTORY_PAGE_SIZE = 100;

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
	 * The member issuing the purge.
	 */
	readonly executor: Member;

	/**
	 * The guild settings used for permissions, responses, and transcripts.
	 */
	readonly config: GuildConfig;
}

export default class Purge extends Command {
	/**
	 * Prevents overlapping command purges in the same channel.
	 */
	private static readonly _activeChannels = new Set<string>();

	public constructor() {
		super({
			name: "purge",
			examples: ["25", "50 --user @member --channel #general"],
			description: "Delete up to 100 messages, optionally filtering by user and channel.",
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
					description: "The number of matching messages to delete, from 1 to 100.",
					type: ApplicationCommandOptionType.Integer,
					required: true,
					min_value: 1,
					max_value: MAX_PURGE_COUNT
				},
				{
					name: "user",
					description: "Only delete messages from this user.",
					type: ApplicationCommandOptionType.User
				},
				{
					name: "channel",
					description: "The channel to purge. Defaults to this channel.",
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
		const channelId = interaction.options.getChannel("channel")?.id ?? interaction.channelId;
		if (!channelId) return config.render("purge.invalid_channel", {});

		return Purge._execute({
			count: interaction.options.getInteger("count")!,
			userId: interaction.options.getUser("user")?.id ?? null,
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
	 * Checks the selected channel, captures matching messages, and deletes the fixed selection.
	 *
	 * @param data - The requested count, filters, invoking member, and guild settings.
	 * @returns The customizable outcome, including a transcript when available.
	 */
	private static async _execute(data: PurgeExecutionData): Promise<ResponseRenderResult> {
		const { config, executor } = data;

		if (!Number.isSafeInteger(data.count) || data.count < 1 || data.count > MAX_PURGE_COUNT) {
			return config.render("purge.invalid_count", {});
		}

		const channel = await client.fetchChannel(data.channelId).catch(() => null);
		if (!channel?.isGuildBased() || channel.guildId !== config.id || !channel.isTextBased()) {
			return config.render("purge.invalid_channel", {});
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
			return config.render("purge.permission_denied", variables);
		}

		const bot = await client.fetchGuildMember(config.id, client.user.id).catch(() => null);
		if (!bot || !channel.permissionsFor(bot).has(REQUIRED_PERMISSIONS)) {
			return config.render("purge.bot_permission_denied", variables);
		}

		if (this._activeChannels.has(channel.id)) return config.render("purge.busy", variables);

		this._activeChannels.add(channel.id);

		try {
			const selection = await this._selectMessages(data).catch(error => {
				captureError(error, "Read message history for a purge.", {
					guildId: config.id,
					channelId: channel.id,
					commandName: "purge"
				});

				return null;
			});
			if (!selection) return config.render("purge.history_failed", variables);

			variables.purge_scanned = selection.scanned;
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
	 * Fetches one history page of at most 100 messages before the invocation.
	 * History is fully selected before deletion starts, so a failed fetch never partially purges.
	 *
	 * @param data - The fixed channel, author filter, count, and history boundary.
	 * @returns Detached selected snapshots and the number of examined messages.
	 */
	private static async _selectMessages(data: PurgeExecutionData): Promise<{
		messages: StoredMessage[];
		scanned: number;
	}> {
		const messages: StoredMessage[] = [];
		let scanned = 0;

		const limit = data.userId ? HISTORY_PAGE_SIZE : data.count;
		const page = await client.fetchChannelMessages(data.channelId, {
			before: data.beforeId,
			limit
		});

		for (const message of page.values()) {
			scanned++;
			if (
				message.channelId !== data.channelId ||
				(message.guildId && message.guildId !== data.config.id)
			) {
				throw new Error(
					"Purge history returned a message outside the selected channel."
				);
			}

			if (BigInt(message.id) >= BigInt(data.beforeId)) continue;
			if (!isBulkDeletable(message.id)) continue;

			if (data.userId && message.author.id !== data.userId) continue;

			messages.push(MessageManager.save(message, data.config.id));
			if (messages.length === data.count) break;
		}

		return { messages, scanned };
	}
}
