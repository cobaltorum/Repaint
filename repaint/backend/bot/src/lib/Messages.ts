import {
	Message as DiscordMessage,
	transformEmbed,
	transformMessageComponent,
	EmbedJSON,
	MessageComponentJSON
} from "@repaint/discord-core";
import { FREE_TIER, TIERS, TierId, tierLimit } from "@repaint/config";
import { log, shardIds } from "@root/Runtime.js";
import {
	ExpiryPass,
	GuildMessageUsage,
	Message,
	SearchByAuthorOptions,
	SearchChannelOptions
} from "./MessageStore.js";
import {
	captureError,
	getMessageAttachmentURLs,
	getMessageText,
	getReplyReferenceId
} from "@lib/Utils.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { TierManager } from "@lib/Tiers.js";
import { StorageCleanup } from "@lib/Storage.js";
import { MessageStoreClient, StoredRow } from "@lib/MessageStore.js";

/**
 * One day, in milliseconds.
 */
const DAY_MS = 86_400_000;

/**
 * Discord's epoch, the start of snowflake timestamps, in milliseconds since the Unix epoch.
 */
const DISCORD_EPOCH = 1_420_070_400_000n;

/**
 * Explains a message missing from the cache.
 */
const MISSING_MESSAGE = "The original message wasn't cached.";

/**
 * Marks a stored row whose embeds and components are Discord's raw JSON.
 */
const RAW_FORMAT = 1;

/**
 * Reads and maintains the messages the message store service keeps for logs, transcripts, and
 * purges.
 *
 * @remarks The service reads new messages from the gateway stream itself. The bot only sends it
 * messages it fetches from Discord, edits, deletions, and the storage rules that need the guild's
 * tier and config.
 */
export class MessageManager {
	/**
	 * Formats a message's content with its attachments, embeds, and sticker noted after it.
	 *
	 * @param message The message to format.
	 * @returns The content, or `(no content)` when the message has nothing to show.
	 */
	public static formatContent(message: Message): string {
		const parts = message.content ? [message.content] : [];

		for (const url of message.attachment_urls) parts.push(`[Attachment: ${url}]`);

		if (message.embeds.length) {
			parts.push(
				`[${message.embeds.length} ${message.embeds.length === 1 ? "embed" : "embeds"}]`
			);
		}

		if (message.sticker_id) parts.push("[Sticker]");

		return parts.join(" ") || "(no content)";
	}

	/**
	 * The connection to the message store service.
	 */
	private static readonly _client = new MessageStoreClient();

	/**
	 * The storage check that's running, if any.
	 */
	private static _storageCheck: Promise<void> | null = null;

	/**
	 * Connects to the message store service.
	 *
	 * @throws Error If the service is unavailable or speaks another protocol version.
	 */
	public static async open(): Promise<void> {
		await this._client.connect();
	}

	/**
	 * Closes the connection once the running storage check finishes.
	 */
	public static async close(): Promise<void> {
		await this._storageCheck;
		this._client.close();
	}

	/**
	 * Stores a message the bot fetched from Discord, such as a purge's channel history. Messages
	 * from the gateway are stored by the service on its own.
	 *
	 * @param message The message to store.
	 * @param guildId The verified guild context when REST history omits it.
	 * @returns The snapshot sent to the store.
	 */
	public static save(message: DiscordMessage, guildId = message.guildId): Message {
		const snapshot = this.serialize(message, guildId);
		const row = {
			...snapshot,
			created_at: snapshot.created_at.getTime(),
			attachment_urls: JSON.stringify(snapshot.attachment_urls),
			embeds: JSON.stringify(snapshot.embeds),
			components: JSON.stringify(snapshot.components)
		};

		void this._client.insert([row]).catch((error: unknown) => {
			captureError(error, "Could not store a fetched message.", {
				guildId: snapshot.guild_id
			});
		});

		return snapshot;
	}

	/**
	 * Gets a stored message without making a Discord REST request.
	 *
	 * @param guildId The guild that owns the message.
	 * @param messageId The Discord ID of the message.
	 * @returns The stored message, or null when it is unavailable.
	 */
	public static async get(guildId: string, messageId: string): Promise<Message | null> {
		const [row] = await this._client.get(guildId, [messageId]);
		if (!row) return null;

		const message = toMessage(row);
		return this._isWithinAge(message) ? message : null;
	}

	/**
	 * Replaces a stored message's content after a partial gateway edit.
	 *
	 * @param data The guild, message, and new content.
	 */
	public static async updateContent(data: {
		guildId: string;
		messageId: string;
		content: string;
	}): Promise<void> {
		await this._client.updateContent(data.guildId, data.messageId, data.content);
	}

	/**
	 * Resolves a bounded group of stored messages.
	 *
	 * @param guildId The guild every returned message must belong to.
	 * @param messageIds Message IDs to resolve; duplicates are removed before applying the limit.
	 * @returns The stored messages, with unavailable IDs omitted and no ordering guarantee.
	 * @throws RangeError If more than 1,000 distinct message IDs are supplied.
	 * @throws Error If the store lookup fails.
	 */
	public static async getMany(
		guildId: string,
		messageIds: readonly string[]
	): Promise<Message[]> {
		const ids = [...new Set(messageIds)];

		if (ids.length === 0) return [];
		if (ids.length > 1_000)
			throw new RangeError("At most 1,000 messages may be retrieved together.");

		const rows = await this._client.get(guildId, ids);

		return rows.map(toMessage).filter(message => this._isWithinAge(message));
	}

	/**
	 * Finds the newest stored messages from one author in a channel.
	 *
	 * @param guildId The guild containing the messages.
	 * @param channelId The channel containing the messages.
	 * @param authorId The author whose messages should be returned.
	 * @param limit The maximum number of messages to return.
	 * @returns The matching messages ordered from newest to oldest.
	 */
	public static async findRecentByAuthor(
		guildId: string,
		channelId: string,
		authorId: string,
		limit: number
	): Promise<Message[]> {
		const rows = await this._client.findRecentByAuthor({
			guildId,
			channelId,
			authorId,
			limit
		});

		return rows.map(toMessage).filter(message => this._isWithinAge(message));
	}

	/**
	 * Gets one page of some authors' messages, newest first, including deleted ones.
	 *
	 * @remarks Pass the oldest returned ID as `beforeId` for the next page.
	 * @param options The authors, guild, channels to limit it to, ID bounds, and page size.
	 * @returns Up to `options.limit` messages, newest first.
	 */
	public static async searchByAuthor(options: SearchByAuthorOptions): Promise<Message[]> {
		const rows = await this._client.searchByAuthor(options);

		return rows.map(toMessage).filter(message => this._isWithinAge(message));
	}

	/**
	 * Gets a channel's messages that aren't deleted.
	 *
	 * @param options The channel, whose messages, the ID bounds, and limit.
	 * @returns The messages from `options.fromId` on, oldest first, or the newest ones, newest first.
	 */
	public static async searchChannel(options: SearchChannelOptions): Promise<Message[]> {
		const rows = await this._client.searchChannel(options);

		return rows.map(toMessage).filter(message => this._isWithinAge(message));
	}

	/**
	 * Marks stored messages as deleted.
	 *
	 * @param guildId The guild the messages belong to.
	 * @param messageIds The IDs of messages Discord accepted for deletion.
	 * @returns A promise that resolves after the rows are updated.
	 */
	public static async markDeleted(
		guildId: string,
		messageIds: readonly string[]
	): Promise<void> {
		if (messageIds.length === 0) return;

		await this._client.markDeleted(guildId, messageIds);
	}

	/**
	 * Captures a lean snapshot without storing author profile data.
	 *
	 * Client's serializer detaches embeds and components, including nested dates
	 * and bitfields, so later mutations cannot change the snapshot.
	 *
	 * @param message The message to capture.
	 * @param guildId The verified guild context when REST history omits it.
	 * @returns The stored message data, with serialized embeds and components.
	 */
	public static serialize(message: DiscordMessage, guildId = message.guildId): Message {
		if (!guildId) throw new TypeError("Message snapshots require a guild context.");

		// Most messages have no embeds or components. Serializing the whole message only to read
		// two empty arrays is the costliest part of caching it, so skip it when both are empty.
		const isPlain =
			Array.isArray(message.embeds) &&
			message.embeds.length === 0 &&
			Array.isArray(message.components) &&
			message.components.length === 0;
		const serialized = isPlain
			? { embeds: [] as ReturnType<DiscordMessage["toJSON"]>["embeds"], components: [] }
			: message.toJSON();
		const stickerId = message.stickerItems[0]?.id ?? null;
		const referenceId = getReplyReferenceId(message);
		const content = getMessageText(message) || null;

		return {
			id: message.id,
			guild_id: guildId,
			author_id: message.author.id,
			author_bot: message.author.bot || Boolean(message.webhookId),
			channel_id: message.channelId,
			sticker_id: stickerId,
			reference_id: referenceId,
			attachment_urls: getMessageAttachmentURLs(message),
			embeds: serialized.embeds,
			components: serialized.components,
			created_at: message.createdAt,
			deleted: false,
			content
		};
	}

	/**
	 * Gets a guild's message cache usage and storage events.
	 *
	 * @param guildId The guild.
	 * @returns The guild's usage.
	 */
	public static async usage(guildId: string): Promise<GuildMessageUsage> {
		const usage = await this._client.usage([guildId]);
		return usage.get(guildId)!;
	}

	/**
	 * Explains why a message isn't in the cache, for logs that can't show it.
	 *
	 * @param guildId The guild the message was sent in.
	 * @param messageId The message.
	 * @returns The explanation, such as "The original message wasn't cached (storage was full)."
	 */
	public static async describeMissing(guildId: string, messageId: string): Promise<string> {
		const createdAt = Number((BigInt(messageId) >> 22n) + DISCORD_EPOCH);

		if (createdAt < Date.now() - this._ageMs(guildId)) return MISSING_MESSAGE;

		const usage = await this.usage(guildId).catch(() => null);
		if (!usage) return MISSING_MESSAGE;

		if (usage.cleanupCutoff !== null && createdAt <= usage.cleanupCutoff)
			return "The original message wasn't cached (removed by storage cleanup).";

		const wasFull =
			usage.fullSince !== null &&
			createdAt >= usage.fullSince &&
			(usage.fullUntil === null || createdAt <= usage.fullUntil);

		return wasFull
			? "The original message wasn't cached (storage was full)."
			: MISSING_MESSAGE;
	}

	/**
	 * Deletes stored messages older than each guild's tier keeps them, and never older than the
	 * global ceiling, from the shards this process owns.
	 *
	 * @remarks Each tier gets one pass: messages older than its age limit are removed, except in
	 * guilds on a higher tier. The highest tier's pass covers every guild.
	 * @returns A promise that resolves after removing expired rows and logging the outcome.
	 * @throws Error If the cleanup fails.
	 */
	public static async deleteExpiredMessages(): Promise<void> {
		const { ttl } = ConfigManager.global.database.messages;
		const now = Date.now();
		const passes: ExpiryPass[] = [];

		for (const tier of TIERS) {
			const isHighest = tier.id === TIERS[TIERS.length - 1]!.id;
			const higher = isHighest
				? new Set<string>()
				: await TierManager.guildsAtLeast((tier.id + 1) as TierId);

			passes.push({
				createdBefore:
					now - Math.min(ttl, tierLimit("message_age_days", tier.id) * DAY_MS),
				exceptGuildIds: [...higher]
			});
		}

		const createdAtThresholdISO = new Date(passes[0]!.createdBefore).toISOString();

		log.info(
			{ component: "database", createdAtThreshold: createdAtThresholdISO },
			"Deleting expired messages..."
		);

		const numDeletedRows = await this._client.deleteExpired(shardIds, passes);

		if (numDeletedRows > 0) {
			log.info(
				{
					component: "database",
					numDeletedRows,
					createdAtThreshold: createdAtThresholdISO
				},
				"Deleted expired messages from the message store."
			);
		} else {
			log.info(
				{ component: "database" },
				"No messages were deleted from the message store."
			);
		}
	}

	/**
	 * Checks the storage of every guild that received messages since the last check, and of every
	 * full guild: runs due cleanup rules and records which guilds are full.
	 *
	 * @returns The running check, shared when one is already in progress.
	 */
	public static checkStorage(): Promise<void> {
		this._storageCheck ??= (async () => {
			const guildIds = await this._client.takeActiveGuilds(shardIds);
			if (guildIds.length === 0) return;

			const usages = await this._client.usage(guildIds);

			for (const guildId of guildIds) {
				const usage = usages.get(guildId);
				if (!usage) continue;

				try {
					await this._checkGuildStorage(guildId, usage);
				} catch (error) {
					captureError(error, "Could not check a guild's message storage.", {
						guild_id: guildId
					});
				}
			}
		})()
			.catch((error: unknown) => {
				captureError(error, "Could not check message storage.");
			})
			.finally(() => {
				this._storageCheck = null;
			});

		return this._storageCheck;
	}

	/**
	 * Runs one guild's message cleanup rule when it's due, then records whether its storage is
	 * full. The service stops storing a full guild's new messages until it's recorded as not full.
	 *
	 * @param guildId The guild.
	 * @param current The guild's usage, read in the batch with the other guilds.
	 * @returns A promise that resolves once the guild is checked.
	 */
	private static async _checkGuildStorage(
		guildId: string,
		current: GuildMessageUsage
	): Promise<void> {
		const config = await ConfigManager.getGuildConfig(guildId);
		let usage = current;
		const plan = StorageCleanup.plan(config, "messages", usage.bytes);

		if (plan) {
			const outcome = await this._client.cleanup({ guildId, ...plan });

			StorageCleanup.report(config, "messages", outcome);
			usage = await this.usage(guildId);

			if (outcome.deletedCount && (usage.cleanupCutoff ?? 0) > Date.now() - DAY_MS)
				BotErrorManager.record({
					code: "storage_cleanup_recent",
					guildId,
					operation: "Clean up cached messages."
				});
		}

		const isFull = StorageCleanup.isFull(config, "messages", usage.bytes);
		const wasFull = usage.fullSince !== null && usage.fullUntil === null;

		if (isFull === wasFull) return;

		await this._client.setFull(guildId, isFull);
		if (isFull) StorageCleanup.reportFull(config, "messages");
	}

	/**
	 * Gets how long a guild's tier keeps cached messages, never longer than the global ceiling.
	 *
	 * @param guildId The guild.
	 * @returns The age limit, in milliseconds.
	 */
	private static _ageMs(guildId: string): number {
		const tier = ConfigManager.guilds.get(guildId)?.tier ?? FREE_TIER;

		return Math.min(
			ConfigManager.global.database.messages.ttl,
			tierLimit("message_age_days", tier) * DAY_MS
		);
	}

	/**
	 * Checks whether a stored message is within its guild's age limit, so a downgrade hides older
	 * messages before the next expiry run removes them.
	 *
	 * @param message The stored message.
	 * @returns Whether the message may be used.
	 */
	private static _isWithinAge(message: Message): boolean {
		return message.created_at.getTime() >= Date.now() - this._ageMs(message.guild_id);
	}
}

/**
 * Converts a row from the service into a snapshot.
 *
 * @remarks Messages the service read from the gateway keep Discord's raw embeds and components,
 * which are converted with Client's own transforms so they match what `Message.toJSON` produces.
 * @param row The stored row.
 * @returns The snapshot.
 */
function toMessage(row: StoredRow): Message {
	const isRaw = row.format === RAW_FORMAT;
	const embeds: unknown[] = JSON.parse(row.embeds);
	const components: unknown[] = JSON.parse(row.components);

	return {
		id: row.id,
		guild_id: row.guild_id,
		author_id: row.author_id,
		author_bot: row.author_bot ?? false,
		channel_id: row.channel_id,
		sticker_id: row.sticker_id,
		created_at: new Date(row.created_at),
		reference_id: row.reference_id,
		attachment_urls: JSON.parse(row.attachment_urls) as string[],
		embeds: (isRaw ? fromRaw(embeds, transformEmbed) : embeds) as EmbedJSON[],
		components: (isRaw
			? fromRaw(components, transformMessageComponent)
			: components) as MessageComponentJSON[],
		content: row.content,
		deleted: row.deleted
	};
}

/**
 * Converts raw Discord values into Client's serialized shape, skipping ones Client can't read, such
 * as a component type it doesn't know yet.
 *
 * @param values The raw values.
 * @param transform Client's transform for them.
 * @returns The serialized values.
 */
function fromRaw<Raw>(values: unknown[], transform: (value: Raw) => unknown): unknown[] {
	const transformed: unknown[] = [];

	for (const value of values) {
		try {
			transformed.push(transform(value as Raw));
		} catch {
			continue;
		}
	}

	// Client's serializer only turns dates into ISO strings and bitfields into strings, which is
	// exactly what JSON does with them.
	return JSON.parse(JSON.stringify(transformed)) as unknown[];
}
