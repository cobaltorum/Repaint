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
	ResponseBody,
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

// The most messages one purge deletes.
const MAX_PURGE_COUNT = 1_000;

// The most messages the command deletes without asking first.
const UNCONFIRMED_PURGE_COUNT = 100;

// How long a confirmation can be answered.
const PROMPT_LIFETIME_MS = 60_000;

// The most messages a purge from a message's menu deletes.
const MAX_MENU_PURGE_COUNT = 100;

// The most channels a server-wide purge deletes in, and the most messages in each.
const MAX_SERVER_PURGE_CHANNELS = 10;
const MAX_SERVER_PURGE_PER_CHANNEL = 100;

// The most messages one message store search returns.
const STORE_PAGE_SIZE = 1_000;

// The most pages a server-wide purge reads. shortcut: someone who sent over 10,000 messages in a
// few channels may keep older ones elsewhere; raise it if that comes up.
const MAX_STORE_PAGES = 10;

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

/**
 * What the command was asked to purge. Without a channel, it covers the whole server and has a user.
 */
type PurgeRequest = Omit<PurgeExecutionData, "channelId" | "fromId"> & {
	readonly channelId: string | null;
};

/**
 * Edits a sent confirmation.
 */
type PromptEditor = (body: ResponseBody) => Promise<unknown>;

export default class Purge extends Command {
	/**
	 * Large purges waiting for confirmation, by the ID of the command that asked, or null once
	 * they're answered.
	 */
	private static readonly _pending = new Map<string, PurgeRequest | null>();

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
			examples: ["25", "50 --user @member --channel #general", "1000 --user @member"],
			description:
				"Delete up to 1,000 messages. With a user and no channel, it deletes theirs in up to 10 channels.",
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
						"Only delete messages from this user, in up to 10 channels unless one is chosen.",
					type: ApplicationCommandOptionType.User
				},
				{
					name: "channel",
					description:
						"The channel to purge. Defaults to this one, or up to 10 channels with a user.",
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
	): Promise<ResponseRenderResult | null> | ResponseRenderResult {
		const count = interaction.options.getInteger("count")!;
		const userId = interaction.options.getUser("user")?.id ?? null;
		const chosenId = interaction.options.getChannel("channel")?.id ?? null;

		// With a user and no channel, it covers the whole server.
		const channelId = chosenId ?? (userId ? null : interaction.channelId);
		if (!channelId && !userId) return config.render("purge.invalid_channel", {});

		return Purge._start(
			{
				count,
				userId,
				channelId,
				beforeId: interaction.id,
				executor: interaction.member,
				config
			},
			async body => {
				await client.editInteractionReply(interaction, body);

				return edited => client.editInteractionReply(interaction, edited);
			}
		);
	}

	public executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> | ResponseRenderResult {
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

		return Purge._start(
			{
				count,
				userId,
				// With a user and no channel, it covers the whole server.
				channelId: userId && rawChannel === null ? null : channelId,
				beforeId: message.id,
				executor: message.member!,
				config
			},
			async body => {
				const sent = await client.createChannelMessage(message.channelId, {
					...body,
					message_reference: { message_id: message.id, fail_if_not_exists: false }
				});

				return edited => client.editChannelMessage(sent.channelId, sent.id, edited);
			}
		);
	}

	/**
	 * Answers a press of a large purge's Delete or Cancel button.
	 *
	 * @param data The command that asked, which button it was, who pressed it, and their guild's
	 * configuration.
	 * @returns What the confirmation shows now, the refusal shown only to whoever pressed, or null
	 * when it was already answered.
	 */
	public static async answer(data: {
		readonly promptId: string;
		readonly isConfirmed: boolean;
		readonly member: Member;
		readonly config: GuildConfig;
		readonly acknowledge: () => Promise<unknown>;
	}): Promise<ResponseRenderResult | null> {
		const { promptId, isConfirmed, member, config } = data;
		const variables = createExecutorMemberVariables(member);
		const pending = this._pending.get(promptId);

		if (pending && member.id !== pending.executor.id)
			return config.render("purge.not_allowed", variables);

		// Claimed before anything else, so two presses can't both purge.
		if (pending) this._pending.set(promptId, null);
		await data.acknowledge();

		if (pending === null) return null;
		// After a restart, nothing remembers the purge but its buttons.
		if (!pending) return withoutButtons(config.render("purge.expired", variables));
		if (!isConfirmed) return withoutButtons(config.render("purge.cancelled", variables));

		return withoutButtons(await this._run({ ...pending, executor: member, config }));
	}

	/**
	 * Purges at once, or asks to confirm first when it's a large purge.
	 *
	 * @param data The purge.
	 * @param send Sends the confirmation, and gives back how to edit it.
	 * @returns The outcome, or null once a confirmation is sent. It's sent here because the usual
	 * reply may be set to delete itself before anyone could answer.
	 */
	private static async _start(
		data: PurgeRequest,
		send: (body: ResponseBody) => Promise<PromptEditor>
	): Promise<ResponseRenderResult | null> {
		if (data.count <= UNCONFIRMED_PURGE_COUNT) return this._run(data);

		const { config, executor, channelId, userId, count, beforeId } = data;
		let selected: readonly StoredMessage[] | null;

		if (channelId) {
			const purge = { ...data, channelId };
			const prepared = await this._prepare(purge);
			if (prepared.refusal) return prepared.refusal;

			selected = (await this._readSelection(purge))?.messages ?? null;
			if (!selected) return config.render("purge.history_failed", prepared.variables);
			if (!selected.length) return config.render("purge.no_matches", prepared.variables);
		} else {
			const purge = { ...data, userId: userId! };
			const variables = serverVariables(purge);

			selected = await this._readServerSelection(purge);
			if (!selected) return config.render("purge.server_history_failed", variables);
			if (!selected.length) return config.render("purge.server_no_matches", variables);
		}

		const response = config.render("purge.confirm", {
			...createExecutorMemberVariables(executor),
			channel_id: channelId,
			channel_mention: channelId ? `<#${channelId}>` : null,
			user_id: userId,
			user_mention: userId ? `<@${userId}>` : null,
			purge_requested: count,
			purge_selected: selected.length,
			purge_channels: new Set(selected.map(message => message.channel_id)).size
		});
		if (response.status !== "ready") return response;

		// Remembered before sending, so a press that comes at once finds it.
		this._pending.set(beforeId, data);

		let edit: PromptEditor;

		try {
			edit = await send(
				withControlRows(response.body, [
					{
						type: ComponentType.ActionRow,
						components: [
							{
								type: ComponentType.Button,
								style: ButtonStyle.Danger,
								label: "Delete",
								custom_id: `purge:confirm:${beforeId}`
							},
							{
								type: ComponentType.Button,
								style: ButtonStyle.Secondary,
								label: "Cancel",
								custom_id: `purge:cancel:${beforeId}`
							}
						]
					}
				])
			);
		} catch (error) {
			this._pending.delete(beforeId);
			throw error;
		}

		setTimeout(() => {
			const isAnswered = this._pending.get(beforeId) === null;
			this._pending.delete(beforeId);
			if (isAnswered) return;

			const expired = withoutButtons(
				config.render("purge.expired", createExecutorMemberVariables(executor))
			);

			// The prompt may have been deleted, which leaves nothing to update.
			if (expired.status === "ready") void edit(expired.body).catch(() => null);
		}, PROMPT_LIFETIME_MS).unref();

		return null;
	}

	/**
	 * Purges a channel, or the whole server when none is chosen.
	 *
	 * @param data The purge.
	 * @returns The outcome.
	 */
	private static _run(data: PurgeRequest): Promise<ResponseRenderResult> {
		const { channelId, userId } = data;

		return channelId
			? this._execute({ ...data, channelId })
			: this._executeServer({ ...data, userId: userId! });
	}

	/**
	 * Asks to confirm deleting a message and those after it.
	 *
	 * @param data The message, its channel, the command that asked, who ran it, and the config.
	 * @returns The confirmation, or why nothing can be deleted.
	 */
	public static async promptFrom(data: PurgeFromData): Promise<ResponseRenderResult> {
		const { config, channelId, fromId, beforeId, userId } = data;
		const purge = { ...data, count: MAX_MENU_PURGE_COUNT };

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
		return this._execute({ ...data, count: MAX_MENU_PURGE_COUNT });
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
	 * Deletes one user's newest messages in up to ten channels, at most 100 in each. Channels where
	 * the moderator or Repaint can't manage messages, or that are being purged already, are skipped.
	 *
	 * @param data The purge: how many, whose, and who asked.
	 * @returns The customizable outcome, with one transcript for every channel.
	 */
	private static async _executeServer(data: ServerPurgeData): Promise<ResponseRenderResult> {
		const { config, executor } = data;

		if (!Number.isSafeInteger(data.count) || data.count < 1 || data.count > MAX_PURGE_COUNT)
			return config.render("purge.invalid_count", {});

		const variables = serverVariables(data);

		if (this._activeGuilds.has(config.id))
			return config.render("purge.server_busy", variables);

		this._activeGuilds.add(config.id);
		const lockedChannels: string[] = [];

		try {
			const selected = await this._readServerSelection(data);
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
	 * Selects a server-wide purge's messages, reporting a history that can't be read.
	 *
	 * @param data The purge.
	 * @returns The messages, or null when the history couldn't be read.
	 */
	private static _readServerSelection(data: ServerPurgeData): Promise<StoredMessage[] | null> {
		return this._selectServerMessages(data).catch(error => {
			captureError(error, "Read message history for a server-wide purge.", {
				guildId: data.config.id,
				commandName: "purge"
			});

			return null;
		});
	}

	/**
	 * Selects a user's newest messages from the message store, newest first, leaving out deleted
	 * ones and any too old to bulk-delete. It takes them from the ten channels they wrote in last,
	 * and at most 100 from each.
	 *
	 * @param data The purge.
	 * @returns Up to `data.count` messages.
	 */
	private static async _selectServerMessages(data: ServerPurgeData): Promise<StoredMessage[]> {
		const afterId = DiscordSnowflake.generate({
			timestamp: Date.now() - SERVER_PURGE_WINDOW_MS
		}).toString();
		const selected: StoredMessage[] = [];
		const taken = new Map<string, number>();
		let beforeId = data.beforeId;

		for (let pages = 0; pages < MAX_STORE_PAGES; pages++) {
			const page = await MessageManager.searchByAuthor({
				guildId: data.config.id,
				authorIds: [data.userId],
				channelIds: [],
				beforeId,
				afterId,
				limit: STORE_PAGE_SIZE
			});

			for (const message of page) {
				if (message.deleted || !isBulkDeletable(message.id)) continue;

				const count = taken.get(message.channel_id) ?? 0;
				if (count >= MAX_SERVER_PURGE_PER_CHANNEL) continue;
				if (!count && taken.size >= MAX_SERVER_PURGE_CHANNELS) continue;

				taken.set(message.channel_id, count + 1);
				selected.push(message);

				if (selected.length >= data.count) return selected;
			}

			// shortcut: a page cut short by the store's age filter ends the search early; fine while
			// the window above is shorter than message retention.
			if (page.length < STORE_PAGE_SIZE) break;
			beforeId = page.at(-1)!.id;
		}

		return selected;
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
			hasMore: messages.length > count
		};
	}
}

/**
 * Builds the variables every server-wide purge response shares, before anything is found.
 */
function serverVariables(data: ServerPurgeData) {
	return {
		...createExecutorMemberVariables(data.executor),
		user_id: data.userId,
		user_mention: `<@${data.userId}>`,
		purge_requested: data.count,
		purge_scanned: 0
	};
}

/**
 * Takes an answered confirmation's buttons away.
 */
function withoutButtons(response: ResponseRenderResult): ResponseRenderResult {
	return response.status === "ready"
		? { ...response, body: withControlRows(response.body, []) }
		: response;
}
