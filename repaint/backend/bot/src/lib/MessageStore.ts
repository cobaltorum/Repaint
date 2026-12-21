import { EmbedJSON, MessageComponentJSON } from "@repaint/discord-core";
import { env } from "@root/Env.js";
import { resolveServiceAddress, ServiceSocket } from "@lib/ServiceSocket.js";

/**
 * A stored message snapshot.
 */
export interface Message {
	/**
	 * The message's ID.
	 */
	id: string;

	/**
	 * The guild the message was sent in.
	 */
	guild_id: string;

	/**
	 * The user who sent the message.
	 */
	author_id: string;

	/**
	 * Whether a bot or a webhook sent it.
	 */
	author_bot: boolean;

	/**
	 * The channel the message was sent in.
	 */
	channel_id: string;

	/**
	 * The first sticker sent with the message, if any.
	 */
	sticker_id: string | null;

	/**
	 * When the message was sent.
	 */
	created_at: Date;

	/**
	 * The message this one replies to, if any. A forward's text and files are part of its own.
	 */
	reference_id: string | null;

	/**
	 * The URLs of the message's attachments.
	 */
	attachment_urls: string[];

	/**
	 * Embeds captured with the message, using Client's serialized representation.
	 */
	embeds: EmbedJSON[];

	/**
	 * Message components, including Components V2, using Client's serialized representation.
	 */
	components: MessageComponentJSON[];

	/**
	 * The message's text, or null when it has none.
	 */
	content: string | null;

	/**
	 * Whether the message was deleted on Discord.
	 */
	deleted: boolean;
}

/**
 * One pass of the expiry job: messages older than a time, outside the guilds that keep them longer.
 */
export interface ExpiryPass {
	/**
	 * The newest creation time removed, in milliseconds since the Unix epoch.
	 */
	readonly createdBefore: number;

	/**
	 * Guilds this pass skips, because their tier keeps messages longer.
	 */
	readonly exceptGuildIds: readonly string[];
}

/**
 * How much one guild stores in the message cache, and what last happened to its storage.
 */
export interface GuildMessageUsage {
	/**
	 * The approximate bytes the guild's cached messages take up.
	 */
	readonly bytes: number;

	/**
	 * When the guild's oldest cached message was sent, in milliseconds since the Unix epoch.
	 */
	readonly oldestCreatedAt: number | null;

	/**
	 * The creation time of the newest message a cleanup rule removed, in milliseconds since the
	 * Unix epoch. Messages sent at or before it may have been removed by cleanup.
	 */
	readonly cleanupCutoff: number | null;

	/**
	 * When the guild's storage last filled up, in milliseconds since the Unix epoch.
	 */
	readonly fullSince: number | null;

	/**
	 * When the guild's storage stopped being full, or null while it's still full.
	 */
	readonly fullUntil: number | null;
}

/**
 * What a cleanup rule removes from one guild's cached messages.
 */
export interface CleanupOptions {
	/**
	 * The guild to clean up.
	 */
	readonly guildId: string;

	/**
	 * The usage, in bytes, to clean down to.
	 */
	readonly targetBytes: number;

	/**
	 * Only messages sent at or before this time are removed first, in milliseconds since the Unix
	 * epoch. Null means any age.
	 */
	readonly createdBefore: number | null;

	/**
	 * Whether newer messages may be removed when older ones aren't enough to reach the target.
	 */
	readonly shouldBypassOverflow: boolean;
}

/**
 * What one cleanup run removed.
 */
export interface CleanupResult {
	/**
	 * How many messages were removed.
	 */
	readonly deletedCount: number;

	/**
	 * How many bytes were freed.
	 */
	readonly freedBytes: number;

	/**
	 * The guild's usage after the cleanup, in bytes.
	 */
	readonly remainingBytes: number;

	/**
	 * Whether usage reached the target.
	 */
	readonly isTargetReached: boolean;
}

/**
 * A search of one channel.
 */
export interface SearchChannelOptions {
	/**
	 * The guild the messages belong to.
	 */
	readonly guildId: string;

	/**
	 * The channel to search.
	 */
	readonly channelId: string;

	/**
	 * Whose messages to find, or null for everyone's.
	 */
	readonly authorId: string | null;

	/**
	 * The first message, included, or null for the newest ones.
	 */
	readonly fromId: string | null;

	/**
	 * The message or interaction to stop before.
	 */
	readonly beforeId: string;

	/**
	 * The most messages to return.
	 */
	readonly limit: number;
}

/**
 * Filters for an author's messages, newest first.
 */
export interface SearchByAuthorOptions {
	/**
	 * The guild the messages belong to.
	 */
	readonly guildId: string;

	/**
	 * The authors whose messages are searched; at least one.
	 */
	readonly authorIds: readonly string[];

	/**
	 * The channels to search, or empty for every channel.
	 */
	readonly channelIds: readonly string[];

	/**
	 * Only messages with a lower ID are included, or null for no upper bound.
	 */
	readonly beforeId: string | null;

	/**
	 * Only messages with a higher ID are included, or null for no lower bound.
	 */
	readonly afterId: string | null;

	/**
	 * The most messages to return.
	 */
	readonly limit: number;
}

/**
 * The protocol version this client speaks, checked when it connects.
 */
const PROTOCOL_VERSION = 1;

/**
 * The service's request opcodes. Replies use the opcode plus 128.
 */
const Operation = {
	Ping: 1,
	Insert: 2,
	Get: 3,
	RecentByAuthor: 4,
	SearchByAuthor: 5,
	UpdateContent: 6,
	MarkDeleted: 7,
	DeleteExpired: 8,
	Usage: 9,
	Cleanup: 10,
	SetFull: 11,
	TakeActiveGuilds: 12,
	SearchChannel: 13
} as const;

/**
 * How long expiry and cleanup may take, in milliseconds. They run in chunks between lookups.
 */
const MAINTENANCE_TIMEOUT_MS = 10 * 60_000;

/**
 * A stored message as the service returns it. Its JSON columns are still text.
 */
export interface StoredRow {
	readonly id: string;
	readonly guild_id: string;
	readonly author_id: string;
	readonly channel_id: string;
	readonly sticker_id: string | null;

	/**
	 * When the message was sent, in milliseconds since the Unix epoch.
	 */
	readonly created_at: number;
	readonly reference_id: string | null;
	readonly attachment_urls: string;
	readonly embeds: string;
	readonly components: string;
	readonly content: string | null;
	readonly deleted: boolean;

	/**
	 * 1 when the embeds and components are Discord's raw JSON, 0 when they're Client's.
	 */
	readonly format: number;

	/**
	 * Whether a bot or a webhook sent it. Missing from a store that hasn't recorded it yet.
	 */
	readonly author_bot?: boolean;
}

/**
 * A message to insert, with its JSON columns already encoded.
 */
export interface InsertRow {
	readonly id: string;
	readonly guild_id: string;
	readonly author_id: string;
	readonly channel_id: string;
	readonly sticker_id: string | null;
	readonly created_at: number;
	readonly reference_id: string | null;
	readonly attachment_urls: string;
	readonly embeds: string;
	readonly components: string;
	readonly content: string | null;
	readonly deleted: boolean;
}

/**
 * The bot's connection to the message store service.
 *
 * @remarks Requests are written in the order they're made, and the service runs requests that
 * touch the same shard in that order, so a lookup sees the inserts made before it.
 */
export class MessageStoreClient {
	/**
	 * The connection to the service.
	 */
	private readonly _socket = new ServiceSocket({
		name: "message store",
		address: resolveServiceAddress(
			"messages",
			env.MESSAGES_SOCKET,
			env.MESSAGES_TCP,
			env.SERVICE_TOKEN
		),
		protocolVersion: PROTOCOL_VERSION,
		timeoutMs: env.MESSAGES_REQUEST_TIMEOUT_MS
	});

	/**
	 * Connects and checks the service speaks this client's protocol.
	 *
	 * @throws Error If the service is unavailable or speaks another protocol version.
	 */
	public connect(): Promise<void> {
		return this._socket.connect();
	}

	/**
	 * Closes the connection and fails the requests waiting on it.
	 */
	public close(): void {
		this._socket.close();
	}

	/**
	 * Inserts messages, skipping ones already stored and ones in full guilds.
	 *
	 * @param messages The messages to insert.
	 * @returns How many were new.
	 */
	public async insert(messages: readonly InsertRow[]): Promise<number> {
		const rows = messages.map(message => [
			message.id,
			message.guild_id,
			message.author_id,
			message.channel_id,
			message.sticker_id,
			message.created_at,
			message.reference_id,
			message.attachment_urls,
			message.embeds,
			message.components,
			message.content,
			message.deleted
		]);

		return Number(await this._request(Operation.Insert, [rows]));
	}

	/**
	 * Gets the stored messages among the IDs that belong to the guild.
	 *
	 * @param guildId The guild the messages must belong to.
	 * @param messageIds The IDs to look up.
	 * @returns The messages found, with missing IDs omitted.
	 */
	public async get(guildId: string, messageIds: readonly string[]): Promise<StoredRow[]> {
		return (await this._request(Operation.Get, [guildId, messageIds])) as StoredRow[];
	}

	/**
	 * Gets an author's newest messages in a channel that aren't deleted.
	 *
	 * @param options The guild, channel, author, and limit.
	 * @returns The messages, newest first.
	 */
	public async findRecentByAuthor(options: {
		guildId: string;
		channelId: string;
		authorId: string;
		limit: number;
	}): Promise<StoredRow[]> {
		const { guildId, channelId, authorId, limit } = options;

		return (await this._request(Operation.RecentByAuthor, [
			guildId,
			channelId,
			authorId,
			limit
		])) as StoredRow[];
	}

	/**
	 * Gets some authors' messages, newest first, including deleted ones.
	 *
	 * @param options The authors, guild, channels to limit it to, ID bounds, and limit.
	 * @returns The matching messages, newest first.
	 */
	public async searchByAuthor(options: SearchByAuthorOptions): Promise<StoredRow[]> {
		return (await this._request(Operation.SearchByAuthor, [
			options.guildId,
			options.authorIds,
			options.channelIds,
			options.beforeId,
			options.afterId,
			options.limit
		])) as StoredRow[];
	}

	/**
	 * Gets a channel's messages that aren't deleted.
	 *
	 * @param options The channel, whose messages, the ID bounds, and limit.
	 * @returns The messages from `fromId` on, oldest first, or the newest ones, newest first.
	 */
	public async searchChannel(options: SearchChannelOptions): Promise<StoredRow[]> {
		return (await this._request(Operation.SearchChannel, [
			options.guildId,
			options.channelId,
			options.authorId,
			options.fromId,
			options.beforeId,
			options.limit
		])) as StoredRow[];
	}

	/**
	 * Replaces a stored message's content.
	 *
	 * @param guildId The guild the message belongs to.
	 * @param messageId The message to update.
	 * @param content The new content.
	 */
	public async updateContent(
		guildId: string,
		messageId: string,
		content: string
	): Promise<void> {
		await this._request(Operation.UpdateContent, [guildId, messageId, content]);
	}

	/**
	 * Marks stored messages as deleted.
	 *
	 * @param guildId The guild the messages belong to.
	 * @param messageIds The messages to mark.
	 */
	public async markDeleted(guildId: string, messageIds: readonly string[]): Promise<void> {
		await this._request(Operation.MarkDeleted, [guildId, messageIds]);
	}

	/**
	 * Removes expired messages from the given shards.
	 *
	 * @param shardIds The shards to clean.
	 * @param passes The cutoffs, each with the guilds it skips.
	 * @returns How many messages were removed.
	 */
	public async deleteExpired(
		shardIds: readonly number[],
		passes: readonly ExpiryPass[]
	): Promise<number> {
		const encoded = passes.map(pass => [pass.createdBefore, pass.exceptGuildIds]);
		const removed = await this._request(
			Operation.DeleteExpired,
			[shardIds, encoded],
			MAINTENANCE_TIMEOUT_MS
		);

		return Number(removed);
	}

	/**
	 * Gets several guilds' message cache usage and storage events.
	 *
	 * @param guildIds The guilds.
	 * @returns Each guild's usage, by guild ID.
	 */
	public async usage(guildIds: readonly string[]): Promise<Map<string, GuildMessageUsage>> {
		const usage = (await this._request(Operation.Usage, [guildIds])) as Record<
			string,
			GuildMessageUsage
		>;

		return new Map(Object.entries(usage));
	}

	/**
	 * Removes a guild's oldest messages until its usage reaches a target.
	 *
	 * @param options The guild, target, age range, and whether newer messages may go.
	 * @returns What the cleanup removed.
	 */
	public async cleanup(options: CleanupOptions): Promise<CleanupResult> {
		const request = [
			options.guildId,
			options.targetBytes,
			options.createdBefore,
			options.shouldBypassOverflow
		];

		return (await this._request(
			Operation.Cleanup,
			request,
			MAINTENANCE_TIMEOUT_MS
		)) as CleanupResult;
	}

	/**
	 * Records that a guild's storage filled up or stopped being full.
	 *
	 * @param guildId The guild.
	 * @param isFull Whether the storage is now full.
	 */
	public async setFull(guildId: string, isFull: boolean): Promise<void> {
		await this._request(Operation.SetFull, [guildId, isFull, Date.now()]);
	}

	/**
	 * Takes the guilds that received messages since the last call, plus the full ones.
	 *
	 * @param shardIds The shards to read.
	 * @returns The guild IDs.
	 */
	public async takeActiveGuilds(shardIds: readonly number[]): Promise<string[]> {
		return (await this._request(Operation.TakeActiveGuilds, [shardIds])) as string[];
	}

	/**
	 * Sends a request and waits for its reply.
	 *
	 * @param operation The request's opcode.
	 * @param payload The request.
	 * @param timeoutMs How long to wait for the reply.
	 * @returns The reply's payload.
	 */
	private _request(operation: number, payload: unknown, timeoutMs?: number): Promise<unknown> {
		return this._socket.request(operation, payload, timeoutMs);
	}
}
