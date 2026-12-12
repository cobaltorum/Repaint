import {
	ApplicationCommandOptionAllowedChannelType,
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	ChannelType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { RawFile } from "@discordjs/rest";
import { MessageLinkRegex, SnowflakeRegex } from "@sapphire/discord-utilities";
import { createExecutorMemberVariables } from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member } from "@repaint/discord-core";
import { captureError, getKnownChannelName } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";
import { Message } from "@lib/MessageStore.js";
import { Args } from "@handlers/Arguments.js";
import { Command, CommandResponse } from "@handlers/Commands.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { MessageManager } from "@lib/Messages.js";
import { TranscriptManager } from "@lib/Transcripts.js";
import { BotErrorManager } from "@lib/BotErrors.js";

/**
 * The most messages one search returns, matching the transcript limit.
 */
const MAX_SEARCH_COUNT = 500;

/**
 * The most users one search covers, counting the base user.
 */
const MAX_SEARCH_USERS = 5;

/**
 * The most channels one search can be limited to.
 */
const MAX_SEARCH_CHANNELS = 5;

/**
 * The channel types a search can be limited to.
 */
const SEARCHABLE_CHANNEL_TYPES: ApplicationCommandOptionAllowedChannelType[] = [
	ChannelType.GuildText,
	ChannelType.GuildAnnouncement,
	ChannelType.GuildVoice,
	ChannelType.GuildStageVoice,
	ChannelType.AnnouncementThread,
	ChannelType.PublicThread,
	ChannelType.PrivateThread
];

/**
 * How many messages each store lookup reads.
 */
const SEARCH_PAGE_SIZE = 100;

/**
 * The most stored messages one search reads, so channels the executor can't see don't make it
 * read the whole store.
 */
const MAX_SCANNED_MESSAGES = 5_000;

/**
 * The most authors whose usernames are fetched from Discord when they aren't cached.
 */
const MAX_FETCHED_AUTHORS = 25;

/**
 * How long fetching uncached usernames may take, in milliseconds.
 */
const AUTHOR_FETCH_TIMEOUT_MS = 5_000;

/**
 * The permissions needed to read a channel's messages.
 */
const REQUIRED_PERMISSIONS =
	PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory;

/**
 * Formats message times in the text file, as dd/mm/yy, such as `23/11/26, 03:02:34`, in UTC.
 */
const DATE_FORMAT = new Intl.DateTimeFormat("en-GB", {
	timeZone: "UTC",
	year: "2-digit",
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
	hourCycle: "h23"
});

/**
 * A validated search request.
 */
interface SearchMessagesData {
	/**
	 * The authors whose messages are searched, the base user first.
	 */
	readonly userIds: readonly string[];

	/**
	 * The most messages to return.
	 */
	readonly count: number;

	/**
	 * The channels to search, or empty for every channel the executor can read.
	 */
	readonly channelIds: readonly string[];

	/**
	 * Only older messages are included. Defaults to the invocation, so the search has a fixed end.
	 */
	readonly beforeId: string;

	/**
	 * Only newer messages are included, or null for no lower bound.
	 */
	readonly afterId: string | null;

	/**
	 * The member running the search.
	 */
	readonly executor: Member;

	/**
	 * The guild settings used for responses and transcripts.
	 */
	readonly config: GuildConfig;
}

/**
 * The `--before` and `--after` bounds of a search.
 */
interface SearchBounds {
	/**
	 * The message the search ends before, or null when not given.
	 */
	readonly beforeId: string | null;

	/**
	 * The message the search starts after, or null when not given.
	 */
	readonly afterId: string | null;
}

/**
 * Names shown for the authors and channels in the text file.
 */
interface TextFileNames {
	/**
	 * Usernames by user ID.
	 */
	readonly usernames: ReadonlyMap<string, string>;

	/**
	 * Channel names by channel ID, or null for channels that couldn't be resolved.
	 */
	readonly channelNames: ReadonlyMap<string, string | null>;
}

export default class SearchMessages extends Command {
	public constructor() {
		super({
			name: "search-messages",
			category: "Moderation",
			defaultAliases: ["search", "find-messages"],
			examples: [
				"50 @member",
				"100 @member -u @second @third -c #general #off-topic",
				"200 @member --before 123456789012345678"
			],
			description: "Search users' stored messages as a transcript and text file.",
			acknowledgement: "defer",
			flags: [
				{ keys: ["before", "b"], parseValue: true },
				{ keys: ["after", "a"], parseValue: true },
				{
					keys: ["user", "u"],
					parseValue: true,
					acceptsValue: value => Args.parseUserId(value) !== null
				},
				{
					keys: ["channel", "c"],
					parseValue: true,
					acceptsValue: value => Args.parseChannelId(value) !== null
				}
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
					description: "The number of messages to find, from 1 to 500.",
					type: ApplicationCommandOptionType.Integer,
					required: true,
					min_value: 1,
					max_value: MAX_SEARCH_COUNT
				},
				{
					name: "user",
					description: "The user whose messages to search.",
					type: ApplicationCommandOptionType.User,
					required: true
				},
				...Array.from({ length: MAX_SEARCH_USERS - 1 }, (_, index) => ({
					name: `user-${index + 2}`,
					description: "Another user whose messages to include.",
					type: ApplicationCommandOptionType.User as const
				})),
				...Array.from({ length: MAX_SEARCH_CHANNELS }, (_, index) => ({
					name: index === 0 ? "channel" : `channel-${index + 1}`,
					description:
						index === 0
							? "Only search this channel. Defaults to every channel you can read."
							: "Another channel to search.",
					type: ApplicationCommandOptionType.Channel as const,
					channel_types: SEARCHABLE_CHANNEL_TYPES
				})),
				{
					name: "before",
					description: "A message ID or link. Only older messages are included.",
					type: ApplicationCommandOptionType.String,
					max_length: 200
				},
				{
					name: "after",
					description: "A message ID or link. Only newer messages are included.",
					type: ApplicationCommandOptionType.String,
					max_length: 200
				}
			]
		};
	}

	public executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<CommandResponse> | CommandResponse {
		const bounds = SearchMessages._parseBounds(
			interaction.options.getString("before"),
			interaction.options.getString("after")
		);
		if (!bounds) return config.render("search_messages.invalid_message", {});

		const { options } = interaction;

		const extraUserIds = Array.from(
			{ length: MAX_SEARCH_USERS - 1 },
			(_, index) => options.getUser(`user-${index + 2}`)?.id
		);
		const channelIds = Array.from(
			{ length: MAX_SEARCH_CHANNELS },
			(_, index) =>
				options.getChannel(index === 0 ? "channel" : `channel-${index + 1}`)?.id
		);

		return SearchMessages._execute({
			userIds: unique([options.getUser("user", true).id, ...extraUserIds]),
			count: options.getInteger("count", true),
			channelIds: unique(channelIds),
			beforeId: bounds.beforeId ?? interaction.id,
			afterId: bounds.afterId,
			executor: interaction.member,
			config
		});
	}

	public executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<CommandResponse> | CommandResponse {
		// `<count> <user>`, then `-u` adds users and `-c` limits the channels, anywhere in the command.
		const count = args.getNumber();
		if (count === null) return config.render("search_messages.invalid_count", {});

		const rawUser = args.getString();
		const baseUserId = rawUser === null ? null : Args.parseUserId(rawUser);

		if (!baseUserId) return config.render("search_messages.invalid_user", {});

		const bounds = SearchMessages._parseBounds(
			args.getOption("before", "b"),
			args.getOption("after", "a")
		);
		if (!bounds) return config.render("search_messages.invalid_message", {});

		// Each value was accepted only because it parses, so these never drop one.
		const extraUserIds = args.getOptions("user", "u").map(value => Args.parseUserId(value));
		const channelIds = args
			.getOptions("channel", "c")
			.map(value => Args.parseChannelId(value));

		if (!args.finished) return config.render("search_messages.invalid_arguments", {});

		return SearchMessages._execute({
			userIds: unique([baseUserId, ...extraUserIds]),
			count,
			channelIds: unique(channelIds),
			beforeId: bounds.beforeId ?? message.id,
			afterId: bounds.afterId,
			executor: message.member!,
			config
		});
	}

	/**
	 * Searches the stored messages, then builds the transcript and text file.
	 *
	 * @param data The author, count, filters, executor, and guild settings.
	 * @returns The customizable outcome, with the text file attached when messages were found.
	 */
	private static async _execute(data: SearchMessagesData): Promise<CommandResponse> {
		const { config, executor } = data;

		const isCountValid =
			Number.isSafeInteger(data.count) &&
			data.count >= 1 &&
			data.count <= MAX_SEARCH_COUNT;
		if (!isCountValid) return config.render("search_messages.invalid_count", {});

		if (data.afterId !== null && BigInt(data.afterId) >= BigInt(data.beforeId)) {
			return config.render("search_messages.invalid_range", {});
		}

		if (data.userIds.length > MAX_SEARCH_USERS)
			return config.render("search_messages.invalid_user", {});

		if (data.channelIds.length > MAX_SEARCH_CHANNELS)
			return config.render("search_messages.invalid_channel", {});

		const hasChannels = data.channelIds.length > 0;
		const variables = {
			...createExecutorMemberVariables(executor),
			user_id: data.userIds.join(", "),
			user_mention: formatList(data.userIds.map(id => `<@${id}>`)),
			user_count: data.userIds.length,
			channel_id: hasChannels ? data.channelIds.join(", ") : null,
			channel_mention: hasChannels
				? formatList(data.channelIds.map(id => `<#${id}>`))
				: null,
			channel_count: data.channelIds.length,
			search_requested: data.count
		};

		const deniedChannelIds: string[] = [];

		for (const channelId of data.channelIds) {
			const channel = await client.fetchChannel(channelId).catch(() => null);
			const isSearchable =
				channel?.isGuildBased() &&
				channel.guildId === config.id &&
				channel.isTextBased();
			if (!isSearchable) return config.render("search_messages.invalid_channel", {});

			if (!channel.permissionsFor(executor).has(REQUIRED_PERMISSIONS))
				deniedChannelIds.push(channelId);
		}

		if (deniedChannelIds.length) {
			return config.render("search_messages.permission_denied", {
				...variables,
				denied_channel_mention: formatList(deniedChannelIds.map(id => `<#${id}>`))
			});
		}

		const canRead = SearchMessages._createReadCheck(data);

		let messages: Message[];
		let references: Map<string, Message>;

		try {
			messages = await SearchMessages._collectMessages(data, canRead);
			references = await SearchMessages._getReferences(messages, config, canRead);
		} catch (error) {
			captureError(error, "Search stored messages.", {
				guildId: config.id,
				channelId: data.channelIds.join(",") || undefined,
				commandName: "search-messages"
			});

			return config.render("search_messages.failed", variables);
		}

		if (!messages.length) return config.render("search_messages.no_matches", variables);

		const { url: transcriptUrl, hasFailed: transcriptFailed } =
			await SearchMessages._createTranscript(messages, data);

		const response = config.render("search_messages.done", {
			...variables,
			search_found: messages.length,
			search_deleted: messages.filter(message => message.deleted).length,
			transcript_url: transcriptUrl,
			transcript_failed: transcriptFailed
		});

		if (!config.hasResponseAttachment("search_messages.done", "messages_file"))
			return response;

		const names = await SearchMessages._getNames(messages, references);
		const text = SearchMessages._formatTextFile(messages, references, names);
		const file: RawFile = {
			name: `messages-${data.userIds.join("-")}.txt`,
			data: Buffer.from(text, "utf8"),
			contentType: "text/plain; charset=utf-8"
		};

		return { ...response, files: [file] };
	}

	/**
	 * Reads the authors' stored messages page by page, newest first, keeping the ones in channels
	 * the executor can read.
	 *
	 * @param data The search's authors, count, channels, and bounds.
	 * @param canRead Checks whether the executor can read a channel.
	 * @returns Up to `data.count` messages, newest first.
	 */
	private static async _collectMessages(
		data: SearchMessagesData,
		canRead: (channelId: string) => Promise<boolean>
	): Promise<Message[]> {
		const messages: Message[] = [];
		let beforeId = data.beforeId;
		let scannedCount = 0;

		while (messages.length < data.count && scannedCount < MAX_SCANNED_MESSAGES) {
			const page = await MessageManager.searchByAuthor({
				guildId: data.config.id,
				authorIds: data.userIds,
				channelIds: data.channelIds,
				beforeId,
				afterId: data.afterId,
				limit: SEARCH_PAGE_SIZE
			});

			for (const message of page) {
				if (messages.length === data.count) break;
				if (await canRead(message.channel_id)) messages.push(message);
			}

			scannedCount += page.length;

			const oldest = page.at(-1);
			if (!oldest || page.length < SEARCH_PAGE_SIZE) break;

			beforeId = oldest.id;
		}

		return messages;
	}

	/**
	 * Gets the stored messages the found messages reply to, in channels the executor can read.
	 *
	 * @param messages The found messages.
	 * @param config The guild the messages belong to.
	 * @param canRead Checks whether the executor can read a channel.
	 * @returns The referenced messages by ID.
	 */
	private static async _getReferences(
		messages: readonly Message[],
		config: GuildConfig,
		canRead: (channelId: string) => Promise<boolean>
	): Promise<Map<string, Message>> {
		const referenceIds = messages.flatMap(message =>
			message.reference_id ? [message.reference_id] : []
		);
		const stored = await MessageManager.getMany(config.id, referenceIds);
		const references = new Map<string, Message>();

		for (const reference of stored) {
			if (await canRead(reference.channel_id)) references.set(reference.id, reference);
		}

		return references;
	}

	/**
	 * Creates a check for whether the executor can read a channel's history, remembering each
	 * answer for the rest of the search.
	 *
	 * @param data The search's channels, executor, and guild.
	 * @returns The check. The search's own channels pass, since they were checked before it ran.
	 */
	private static _createReadCheck(
		data: SearchMessagesData
	): (channelId: string) => Promise<boolean> {
		const answers = new Map<string, boolean>();

		return async channelId => {
			if (data.channelIds.includes(channelId)) return true;

			const known = answers.get(channelId);
			if (known !== undefined) return known;

			const channel = await client.fetchChannel(channelId).catch(() => null);
			const canRead =
				channel?.isGuildBased() === true &&
				channel.guildId === data.config.id &&
				channel.permissionsFor(data.executor).has(REQUIRED_PERMISSIONS);

			answers.set(channelId, canRead);
			return canRead;
		};
	}

	/**
	 * Resolves the usernames and channel names shown in the text file.
	 *
	 * @param messages The found messages.
	 * @param references The messages they reply to.
	 * @returns The names, with user IDs standing in for usernames that couldn't be resolved.
	 */
	private static async _getNames(
		messages: readonly Message[],
		references: ReadonlyMap<string, Message>
	): Promise<TextFileNames> {
		const allMessages = [...messages, ...references.values()];
		const authorIds = [...new Set(allMessages.map(message => message.author_id))];
		const usernames = new Map<string, string>();
		const signal = AbortSignal.timeout(AUTHOR_FETCH_TIMEOUT_MS);
		let fetchedCount = 0;

		for (const authorId of authorIds) {
			let user = client.state.users.get(authorId) ?? null;

			if (!user && fetchedCount < MAX_FETCHED_AUTHORS && !signal.aborted) {
				fetchedCount++;
				user = await client.fetchUser(authorId, { signal }).catch(() => null);
			}

			usernames.set(authorId, user?.username ?? authorId);
		}

		const channelNames = new Map<string, string | null>();

		for (const message of messages) {
			const channel = client.state.channels.get(message.channel_id);

			channelNames.set(
				message.channel_id,
				channel && "name" in channel ? getKnownChannelName(channel) : null
			);
		}

		return { usernames, channelNames };
	}

	/**
	 * Formats the found messages as plain text, in one section per channel like the transcript.
	 * Channels are ordered by their newest message, and each section lists its messages newest
	 * first, with each reply shown under the message it replies to.
	 *
	 * @param messages The found messages, newest first.
	 * @param references The messages they reply to.
	 * @param names The usernames and channel names to show.
	 * @returns The file's text.
	 */
	private static _formatTextFile(
		messages: readonly Message[],
		references: ReadonlyMap<string, Message>,
		names: TextFileNames
	): string {
		// Maps keep insertion order, so channels follow the order of their newest message.
		const sections = new Map<string, Message[]>();

		for (const message of messages) {
			const section = sections.get(message.channel_id);

			if (section) {
				section.push(message);
			} else {
				sections.set(message.channel_id, [message]);
			}
		}

		const blocks = [...sections].map(([channelId, channelMessages]) => {
			const name = names.channelNames.get(channelId);
			const heading = `${name ? `#${name}` : "Unknown channel"} (${channelId}) - ${channelMessages.length} ${channelMessages.length === 1 ? "message" : "messages"}`;
			const entries = channelMessages.map(message =>
				SearchMessages._formatEntry(message, references, names)
			);

			return `${heading}\n${"=".repeat(heading.length)}\n\n${entries.join("\n\n")}`;
		});

		return `${blocks.join("\n\n\n")}\n`;
	}

	/**
	 * Formats one found message, with the message it replies to above it.
	 *
	 * @param message The found message.
	 * @param references The messages the found messages reply to.
	 * @param names The usernames to show.
	 * @returns The formatted entry.
	 */
	private static _formatEntry(
		message: Message,
		references: ReadonlyMap<string, Message>,
		names: TextFileNames
	): string {
		if (!message.reference_id) return SearchMessages._formatLine(message, names, "");

		const reference = references.get(message.reference_id);
		const referenceLine = reference
			? SearchMessages._formatLine(reference, names, "")
			: "(original message not stored)";
		const replyLine = SearchMessages._formatLine(message, names, "     ");

		return `REFERENCE: ${referenceLine}\n └──${replyLine}`;
	}

	/**
	 * Formats one message, such as `[23/11/26, 03:02:34] @user - hello`.
	 *
	 * @param message The message to format.
	 * @param names The usernames to show.
	 * @param indent The indentation for the content's continuation lines.
	 * @returns The formatted message.
	 */
	private static _formatLine(message: Message, names: TextFileNames, indent: string): string {
		const date = DATE_FORMAT.format(message.created_at);
		const deletedTag = message.deleted ? " [deleted]" : "";
		const username = names.usernames.get(message.author_id) ?? message.author_id;
		const content = MessageManager.formatContent(message).replace(
			/\r?\n/g,
			`\n${indent}    `
		);

		return `[${date}]${deletedTag} @${username} - ${content}`;
	}

	/**
	 * Creates the search's transcript, reporting a failure without failing the search.
	 *
	 * @param messages The found messages.
	 * @param data The search's guild settings.
	 * @returns The transcript URL, or null when transcripts are off or it failed, and whether it failed.
	 */
	private static async _createTranscript(
		messages: readonly Message[],
		data: SearchMessagesData
	): Promise<{ url: string | null; hasFailed: boolean }> {
		const { config } = data;
		const channelIds = new Set(messages.map(message => message.channel_id));
		const [onlyChannelId] = channelIds;
		const channelId = channelIds.size === 1 ? (onlyChannelId ?? null) : null;

		try {
			const url = await TranscriptManager.create({
				config,
				channelId,
				title: "Message search",
				messages
			});

			return { url, hasFailed: false };
		} catch (error) {
			if (error instanceof RangeError) {
				BotErrorManager.record({
					code: "transcript_limit",
					guildId: config.id,
					channelId: channelId ?? undefined,
					operation: "Create a message search transcript."
				});
			} else {
				captureError(error, "Create a message search transcript.", {
					guildId: config.id,
					channelId
				});
			}

			return { url: null, hasFailed: true };
		}
	}

	/**
	 * Parses the `--before` and `--after` values, each a message ID or link.
	 *
	 * @param rawBeforeId The `--before` value, or null when not given.
	 * @param rawAfterId The `--after` value, or null when not given.
	 * @returns The message IDs, or null when a given value isn't a message ID or link.
	 */
	private static _parseBounds(
		rawBeforeId: string | null,
		rawAfterId: string | null
	): SearchBounds | null {
		const beforeId =
			rawBeforeId === null ? null : SearchMessages._parseMessageId(rawBeforeId);
		const afterId = rawAfterId === null ? null : SearchMessages._parseMessageId(rawAfterId);

		const isBeforeInvalid = rawBeforeId !== null && beforeId === null;
		const isAfterInvalid = rawAfterId !== null && afterId === null;
		if (isBeforeInvalid || isAfterInvalid) return null;

		return { beforeId, afterId };
	}

	/**
	 * Parses a message ID or message link.
	 *
	 * @param value The value to parse.
	 * @returns The message ID, or null when the value is neither.
	 */
	private static _parseMessageId(value: string): string | null {
		const trimmed = value.trim();

		return (
			MessageLinkRegex.exec(trimmed)?.groups?.messageId ??
			SnowflakeRegex.exec(trimmed)?.groups?.id ??
			null
		);
	}
}

/**
 * Removes repeated and missing IDs, keeping the first of each in order.
 *
 * @param ids The IDs.
 * @returns The distinct IDs.
 */
function unique(ids: readonly (string | null | undefined)[]): string[] {
	return [...new Set(ids.filter((id): id is string => typeof id === "string"))];
}

/**
 * Joins items the way a sentence lists them, such as `a, b and c`.
 *
 * @param items The items.
 * @returns The list.
 */
function formatList(items: readonly string[]): string {
	if (items.length <= 1) return items[0] ?? "";

	return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}
