import { GuildMessage, Message } from "@repaint/discord-core";
import { PermissionFlagsBits, Snowflake } from "@discordjs/core";
import { compileRegexSet, validateRegex, CompiledRegexSet } from "@repaint/utils";
import { captureError, truncate, getMessageAttachmentURLs, getMessageText } from "@lib/Utils.js";
import { client, database } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { ConfigManager } from "@config/ConfigManager.js";

/**
 * The stored meaning of an included channel scope.
 */
export const HighlightChannelScopeType = {
	/**
	 * Only explicitly included locations may trigger a highlight.
	 */
	Include: 0,
	/**
	 * Explicitly excluded locations may not trigger a highlight.
	 */
	Exclude: 1
} as const;

/**
 * A stored highlight channel-scope type.
 */
export type HighlightChannelScopeType =
	(typeof HighlightChannelScopeType)[keyof typeof HighlightChannelScopeType];

/**
 * A member's persisted highlight configuration.
 */
export interface HighlightSettings {
	/**
	 * The member's Discord user ID.
	 */
	readonly userId: Snowflake;

	/**
	 * The guild containing the settings.
	 */
	readonly guildId: Snowflake;

	/**
	 * The configured safe regular expressions.
	 */
	readonly patterns: readonly string[];

	/**
	 * Users who may not trigger these highlights.
	 */
	readonly userBlacklist: readonly Snowflake[];

	/**
	 * Explicit channel, thread, or category scopes.
	 */
	readonly channelScopes: readonly HighlightChannelScope[];
}

/**
 * One channel, thread, or category scope.
 */
export interface HighlightChannelScope {
	/**
	 * The scoped channel, thread, or category ID.
	 */
	readonly channelId: Snowflake;

	/**
	 * Whether the location is included or excluded.
	 */
	readonly type: HighlightChannelScopeType;
}

/**
 * A compiled per-member subscription used by the message hot path.
 */
interface CompiledHighlight {
	/**
	 * The subscribing member's Discord user ID.
	 */
	readonly userId: Snowflake;

	/**
	 * Users who may not trigger this subscription.
	 */
	readonly userBlacklist: ReadonlySet<Snowflake>;

	/**
	 * Locations explicitly included by the subscriber.
	 */
	readonly includedChannelIds: ReadonlySet<Snowflake>;

	/**
	 * Locations explicitly excluded by the subscriber.
	 */
	readonly excludedChannelIds: ReadonlySet<Snowflake>;
}

/**
 * One compiled subscription paired with its temporary pattern indexes.
 */
interface IndexedHighlight {
	/**
	 * The subscription retained by the guild snapshot.
	 */
	readonly highlight: CompiledHighlight;

	/**
	 * Guild-wide pattern indexes in the subscriber's configured order.
	 */
	readonly patternIndexes: readonly number[];
}

/**
 * One bounded shard of guild-wide highlight expressions.
 */
interface CompiledHighlightMatcher {
	/**
	 * The first guild-wide pattern index represented by this matcher.
	 */
	readonly offset: number;

	/**
	 * The native multi-pattern matcher.
	 */
	readonly matcher: CompiledRegexSet;

	/**
	 * Reusable storage populated by the native matcher.
	 */
	readonly bits: Uint32Array;
}

/**
 * A cached guild subscription snapshot.
 */
interface CachedGuildHighlights {
	/**
	 * The time at which this snapshot should be reloaded.
	 */
	readonly expiresAt: number;

	/**
	 * Every valid subscription in the guild.
	 */
	readonly highlights: readonly CompiledHighlight[];

	/**
	 * Every unique valid pattern in guild-wide index order.
	 */
	readonly patterns: readonly string[];

	/**
	 * Bounded native matchers covering the guild's unique patterns.
	 */
	readonly matchers: readonly CompiledHighlightMatcher[];

	/**
	 * Reusable native match results indexed by guild-wide pattern index.
	 */
	readonly matchedPatterns: Uint32Array;

	/**
	 * Start offsets into the flat subscriber index for every pattern.
	 */
	readonly patternSubscriberOffsets: Uint32Array;

	/**
	 * Subscriber indexes grouped contiguously by pattern.
	 */
	readonly patternSubscribers: Uint32Array;

	/**
	 * Subscriber-local pattern order parallel to the flat subscriber index.
	 */
	readonly patternSubscriberOrders: Uint8Array;

	/**
	 * Reusable bitset containing subscribers selected by matched patterns.
	 */
	readonly matchedSubscribers: Uint32Array;

	/**
	 * First matching guild pattern selected for every matched subscriber.
	 */
	readonly matchedSubscriberPatterns: Uint32Array;

	/**
	 * Configured order of the selected pattern for every matched subscriber.
	 */
	readonly matchedSubscriberPatternOrders: Uint8Array;

	/**
	 * Approximate native bytes retained by the compiled matchers.
	 */
	readonly nativeMemory: number;
}

/**
 * The maximum number of guild snapshots retained in memory.
 */
const MaximumCachedGuilds = 1_000;

/**
 * The maximum estimated matcher memory accepted from one guild.
 */
const MaximumGuildPatternMemory = 8 * 1024 * 1024;

/**
 * The maximum number of unique patterns compiled for one guild.
 */
const MaximumGuildPatterns = 10_000;

/**
 * The maximum compiled native matcher memory retained across guilds.
 */
const MaximumCachedNativeMemory = 128 * 1024 * 1024;

/**
 * The maximum number of expressions compiled into one native highlight matcher.
 */
const PatternsPerMatcher = 512;

/**
 * How long a guild snapshot remains valid without an explicit invalidation.
 */
const GuildCacheLifetime = 5 * 60_000;

/**
 * The maximum number of pairwise notification cooldowns retained in memory.
 */
const MaximumCooldowns = 100_000;

/**
 * The maximum number of highlight notifications created from one message.
 */
const MaximumNotificationsPerMessage = 100;

export class HighlightManager {
	/**
	 * Cached, compiled subscriptions keyed by guild ID.
	 */
	private static readonly _guilds = new Map<Snowflake, CachedGuildHighlights>();

	/**
	 * Approximate native matcher memory retained by cached snapshots.
	 */
	private static _nativeMemory = 0;

	/**
	 * In-flight guild loads shared between concurrent message events.
	 */
	private static readonly _loads = new Map<Snowflake, Promise<CachedGuildHighlights>>();

	/**
	 * Notification cooldown expirations keyed by guild, subscriber, and author.
	 */
	private static readonly _cooldowns = new Map<string, number>();

	/**
	 * Processes one message against the guild's compiled highlight subscriptions.
	 *
	 * @param message The newly created guild message.
	 * @param config The already-loaded guild configuration.
	 */
	public static async process(message: GuildMessage, config: GuildConfig): Promise<void> {
		// Forwarded text is matched too, without the label that introduces it.
		const text = getMessageText(message, false);
		if (!config.data.highlights.enabled || text.length === 0) return;

		const snapshot = await this._getGuildHighlights(message.guildId);
		if (snapshot.matchers.length === 0) return;

		snapshot.matchedPatterns.fill(0);
		let matched = false;

		for (const matcher of snapshot.matchers) {
			if (!matcher.matcher.fillMatchingPatternBits(text, matcher.bits)) continue;

			matched = true;
			snapshot.matchedPatterns.set(matcher.bits, matcher.offset >>> 5);
		}

		if (!matched) return;

		this._selectMatchedSubscribers(snapshot);

		const channelIds = this._getChannelScopeIds(message);
		const now = Date.now();
		const sends: Promise<unknown>[] = [];

		for (let wordIndex = 0; wordIndex < snapshot.matchedSubscribers.length; wordIndex++) {
			let word = snapshot.matchedSubscribers[wordIndex]!;

			while (word !== 0) {
				const bit = 31 - Math.clz32(word & -word);
				const highlightIndex = (wordIndex << 5) + bit;
				const highlight = snapshot.highlights[highlightIndex]!;

				word &= word - 1;

				if (highlight.userId === message.author.id) continue;
				if (highlight.userBlacklist.has(message.author.id)) continue;
				if (!this._isChannelInScope(highlight, channelIds)) continue;
				if (
					this._hasActiveCooldown(
						message.guildId,
						highlight.userId,
						message.author.id,
						now
					)
				)
					continue;

				const matchedIndex = snapshot.matchedSubscriberPatterns[highlightIndex]!;

				sends.push(
					this._sendNotification(
						message,
						highlight.userId,
						snapshot.patterns[matchedIndex]!,
						config
					)
				);

				if (sends.length >= MaximumNotificationsPerMessage) break;
			}

			if (sends.length >= MaximumNotificationsPerMessage) break;
		}

		if (sends.length === 0) return;

		Promise.allSettled(sends);
	}

	/**
	 * Gets one member's persisted highlight settings.
	 *
	 * @param guildId The guild containing the settings.
	 * @param userId The member who owns the settings.
	 * @returns The stored settings, or an empty settings object when none exist.
	 */
	public static async getSettings(
		guildId: Snowflake,
		userId: Snowflake
	): Promise<HighlightSettings> {
		const [highlight, scopes] = await Promise.all([
			database
				.selectFrom("Highlight")
				.select(["patterns", "user_blacklist"])
				.where("guild_id", "=", guildId)
				.where("user_id", "=", userId)
				.executeTakeFirst(),
			database
				.selectFrom("HighlightChannelScope")
				.select(["channel_id", "type"])
				.where("guild_id", "=", guildId)
				.where("user_id", "=", userId)
				.execute()
		]);

		return {
			guildId,
			userId,
			patterns: highlight?.patterns ?? [],
			userBlacklist: highlight?.user_blacklist ?? [],
			channelScopes: scopes.flatMap(scope =>
				this._isScopeType(scope.type)
					? [{ channelId: scope.channel_id, type: scope.type }]
					: []
			)
		};
	}

	/**
	 * Replaces one member's pattern list.
	 *
	 * @param guildId The guild containing the settings.
	 * @param userId The member who owns the settings.
	 * @param patterns The complete replacement pattern list.
	 */
	public static async setPatterns(
		guildId: Snowflake,
		userId: Snowflake,
		patterns: readonly string[]
	): Promise<void> {
		await database
			.insertInto("Highlight")
			.values({ guild_id: guildId, user_id: userId, patterns: [...patterns] })
			.onConflict(conflict =>
				conflict
					.columns(["user_id", "guild_id"])
					.doUpdateSet({ patterns: [...patterns] })
			)
			.execute();

		this.invalidate(guildId);
	}

	/**
	 * Replaces one member's user blacklist.
	 *
	 * @param guildId The guild containing the settings.
	 * @param userId The member who owns the settings.
	 * @param blacklist The complete replacement blacklist.
	 */
	public static async setUserBlacklist(
		guildId: Snowflake,
		userId: Snowflake,
		blacklist: readonly Snowflake[]
	): Promise<void> {
		await database
			.insertInto("Highlight")
			.values({ guild_id: guildId, user_id: userId, user_blacklist: [...blacklist] })
			.onConflict(conflict =>
				conflict
					.columns(["user_id", "guild_id"])
					.doUpdateSet({ user_blacklist: [...blacklist] })
			)
			.execute();

		this.invalidate(guildId);
	}

	/**
	 * Adds one channel scope for a member.
	 *
	 * @param guildId The guild containing the settings.
	 * @param userId The member who owns the settings.
	 * @param channelId The channel, thread, or category to scope.
	 * @param type Whether the location should be included or excluded.
	 */
	public static async addChannelScope(
		guildId: Snowflake,
		userId: Snowflake,
		channelId: Snowflake,
		type: HighlightChannelScopeType
	): Promise<void> {
		await this._ensureSettings(guildId, userId);
		await database
			.insertInto("HighlightChannelScope")
			.values({ guild_id: guildId, user_id: userId, channel_id: channelId, type })
			.execute();

		this.invalidate(guildId);
	}

	/**
	 * Removes one channel scope for a member.
	 *
	 * @param guildId The guild containing the settings.
	 * @param userId The member who owns the settings.
	 * @param channelId The channel, thread, or category to remove.
	 */
	public static async removeChannelScope(
		guildId: Snowflake,
		userId: Snowflake,
		channelId: Snowflake
	): Promise<void> {
		await database
			.deleteFrom("HighlightChannelScope")
			.where("guild_id", "=", guildId)
			.where("user_id", "=", userId)
			.where("channel_id", "=", channelId)
			.execute();

		this.invalidate(guildId);
	}

	/**
	 * Removes all channel scopes for a member.
	 *
	 * @param guildId The guild containing the settings.
	 * @param userId The member who owns the settings.
	 */
	public static async clearChannelScopes(guildId: Snowflake, userId: Snowflake): Promise<void> {
		await database
			.deleteFrom("HighlightChannelScope")
			.where("guild_id", "=", guildId)
			.where("user_id", "=", userId)
			.execute();

		this.invalidate(guildId);
	}

	/**
	 * Removes all highlight settings for a member.
	 *
	 * @param guildId The guild containing the settings.
	 * @param userId The member whose settings should be removed.
	 */
	public static async clearSettings(guildId: Snowflake, userId: Snowflake): Promise<void> {
		await database
			.deleteFrom("Highlight")
			.where("guild_id", "=", guildId)
			.where("user_id", "=", userId)
			.execute();

		this.invalidate(guildId);
	}

	/**
	 * Invalidates a guild's compiled subscriptions.
	 *
	 * @param guildId The guild whose snapshot should be discarded.
	 */
	public static invalidate(guildId: Snowflake): void {
		const cached = this._guilds.get(guildId);
		if (cached) this._nativeMemory -= cached.nativeMemory;

		this._guilds.delete(guildId);
	}

	/**
	 * Sends one rendered highlight notification after checking current guild membership and
	 * channel access.
	 *
	 * @param message The message that matched.
	 * @param userId The subscribing member's ID.
	 * @param pattern The matched pattern source.
	 * @param config The guild configuration used to render the notification.
	 */
	private static async _sendNotification(
		message: GuildMessage,
		userId: Snowflake,
		pattern: string,
		config: GuildConfig
	): Promise<Message | null> {
		const channel = message.channel;
		if (!channel?.isGuildBased()) return null;

		const member = await client.fetchGuildMember(message.guildId, userId).catch(() => null);

		if (!member) return null;
		if (!channel.permissionsFor(member).has(PermissionFlagsBits.ViewChannel)) return null;
		// Members who lost access to /highlights keep their saved highlights but stop receiving them.
		if (!(await config.canExecuteApplicationCommand(member, "highlights"))) return null;

		if (
			this._claimCooldown(
				message.guildId,
				userId,
				message.author.id,
				config.data.highlights.notification_cooldown_ms
			)
		)
			return null;

		const userConfig = await ConfigManager.getUserConfig(userId);
		const attachmentURLs = getMessageAttachmentURLs(message);
		const rendered = userConfig.render("highlights.notification", message.guildId, {
			highlight_pattern: pattern,
			message_id: message.id,
			message_url: message.url ?? "",
			message_content: truncate(getMessageText(message), 3_800),
			message_created_at: message.createdAt.toISOString(),
			message_created_timestamp: Math.floor(message.createdTimestamp / 1_000),
			message_attachment_count: attachmentURLs.length,
			message_attachment_urls: attachmentURLs.join("\n"),
			channel_id: message.channelId,
			channel_name: channel.name,
			channel_mention: `<#${message.channelId}>`,
			author_id: message.author.id,
			author_username: message.author.username,
			author_display_name: message.member?.displayName ?? message.author.displayName,
			author_tag: message.author.tag,
			author_mention: message.author.toString(),
			author_avatar_url:
				message.member?.displayAvatarURL() ?? message.author.displayAvatarURL(),
			author_global_avatar_url: message.author.displayAvatarURL(),
			author_is_bot: message.author.bot
		});

		if (rendered.status !== "ready") return null;

		return client.createDMMessage(userId, rendered.body).catch(() => null);
	}

	/**
	 * Gets a cached guild snapshot, sharing database work between concurrent events.
	 *
	 * @param guildId The guild whose subscriptions should be loaded.
	 * @returns The guild's compiled subscriptions.
	 */
	private static async _getGuildHighlights(guildId: Snowflake): Promise<CachedGuildHighlights> {
		const cached = this._guilds.get(guildId);
		if (cached && cached.expiresAt > Date.now()) return cached;

		const active = this._loads.get(guildId);
		if (active) return active;

		const load = this._loadGuildHighlights(guildId).finally(() => {
			this._loads.delete(guildId);
		});

		this._loads.set(guildId, load);
		return load;
	}

	/**
	 * Loads and compiles one guild's persisted subscriptions.
	 *
	 * @param guildId The guild whose subscriptions should be loaded.
	 * @returns The compiled subscriptions.
	 */
	private static async _loadGuildHighlights(guildId: Snowflake): Promise<CachedGuildHighlights> {
		const [rows, scopes] = await Promise.all([
			database
				.selectFrom("Highlight")
				.select(["user_id", "patterns", "user_blacklist"])
				.where("guild_id", "=", guildId)
				.execute(),
			database
				.selectFrom("HighlightChannelScope")
				.select(["user_id", "channel_id", "type"])
				.where("guild_id", "=", guildId)
				.execute()
		]);

		const scopesByUser = new Map<Snowflake, typeof scopes>();

		for (const scope of scopes) {
			const entries = scopesByUser.get(scope.user_id);
			if (entries) entries.push(scope);
			else scopesByUser.set(scope.user_id, [scope]);
		}

		const { patterns, patternIndexesByUser } = this._indexGuildPatterns({ guildId, rows });

		const indexedHighlights = rows.flatMap<IndexedHighlight>(row => {
			const patternIndexes = patternIndexesByUser.get(row.user_id);
			if (!patternIndexes) return [];

			const includedChannelIds = new Set<Snowflake>();
			const excludedChannelIds = new Set<Snowflake>();

			for (const scope of scopesByUser.get(row.user_id) ?? []) {
				if (scope.type === HighlightChannelScopeType.Include)
					includedChannelIds.add(scope.channel_id);
				else if (scope.type === HighlightChannelScopeType.Exclude)
					excludedChannelIds.add(scope.channel_id);
			}

			return [
				{
					patternIndexes,
					highlight: {
						includedChannelIds,
						excludedChannelIds,
						userId: row.user_id,
						userBlacklist: new Set(row.user_blacklist)
					}
				}
			];
		});
		const highlights = indexedHighlights.map(entry => entry.highlight);
		const matchers: CompiledHighlightMatcher[] = [];

		for (let offset = 0; offset < patterns.length; offset += PatternsPerMatcher) {
			const matcherPatterns = patterns.slice(offset, offset + PatternsPerMatcher);

			matchers.push({
				offset,
				matcher: compileRegexSet(matcherPatterns, {
					caseInsensitive: true,
					matchAll: true
				}),
				bits: new Uint32Array(Math.ceil(matcherPatterns.length / 32))
			});
		}

		const { offsets, subscribers, orders } = this._createPatternSubscriberIndex(
			indexedHighlights,
			patterns.length
		);

		const snapshot: CachedGuildHighlights = {
			highlights,
			patterns,
			matchers,
			matchedPatterns: new Uint32Array(Math.ceil(patterns.length / 32)),
			patternSubscriberOffsets: offsets,
			patternSubscribers: subscribers,
			patternSubscriberOrders: orders,
			matchedSubscribers: new Uint32Array(Math.ceil(highlights.length / 32)),
			matchedSubscriberPatterns: new Uint32Array(highlights.length),
			matchedSubscriberPatternOrders: new Uint8Array(highlights.length),
			expiresAt: Date.now() + GuildCacheLifetime,
			nativeMemory: matchers.reduce(
				(total, matcher) => total + matcher.matcher.memoryUsage,
				0
			)
		};

		const previous = this._guilds.get(guildId);
		if (previous) this._nativeMemory -= previous.nativeMemory;

		this._guilds.delete(guildId);
		this._guilds.set(guildId, snapshot);
		this._nativeMemory += snapshot.nativeMemory;

		while (
			this._guilds.size > MaximumCachedGuilds ||
			this._nativeMemory > MaximumCachedNativeMemory
		) {
			const oldest = this._guilds.keys().next().value;
			if (oldest === undefined) break;

			const removed = this._guilds.get(oldest);

			this._guilds.delete(oldest);
			if (removed) this._nativeMemory -= removed.nativeMemory;
		}

		return snapshot;
	}

	/**
	 * Deduplicates persisted expressions and records subscriber order within the existing limits.
	 * Validation and memory accounting happen only while building a guild snapshot.
	 */
	private static _indexGuildPatterns(data: {
		guildId: Snowflake;
		rows: readonly { user_id: Snowflake; patterns: readonly string[] }[];
	}): { patterns: string[]; patternIndexesByUser: Map<Snowflake, number[]> } {
		const { guildId, rows } = data;
		const patterns: string[] = [];
		const patternIndexBySource = new Map<string, number>();
		const patternIndexesByUser = new Map<Snowflake, number[]>();
		const rejectedPatterns = new Set<string>();
		let patternMemory = 0;

		for (const row of rows) {
			const indexes: number[] = [];

			for (const source of row.patterns) {
				if (rejectedPatterns.has(source)) continue;

				const existingIndex = patternIndexBySource.get(source);
				if (existingIndex !== undefined) {
					if (!indexes.includes(existingIndex)) indexes.push(existingIndex);
					continue;
				}

				if (patterns.length >= MaximumGuildPatterns) {
					rejectedPatterns.add(source);
					continue;
				}

				try {
					const memory = validateRegex(source, { caseInsensitive: true });
					if (patternMemory + memory > MaximumGuildPatternMemory) {
						rejectedPatterns.add(source);
						continue;
					}

					patternMemory += memory;
				} catch (error) {
					rejectedPatterns.add(source);
					captureError(error, "Ignored an invalid persisted highlight pattern.", {
						manager: "highlights",
						guildId,
						userId: row.user_id,
						pattern: source
					});
					continue;
				}

				const index = patterns.length;
				patterns.push(source);
				patternIndexBySource.set(source, index);
				indexes.push(index);
			}

			if (indexes.length) patternIndexesByUser.set(row.user_id, indexes);
		}

		return { patterns, patternIndexesByUser };
	}

	/**
	 * Ensures the owner row needed by related settings exists.
	 *
	 * @param guildId The guild containing the settings.
	 * @param userId The member who owns the settings.
	 */
	private static async _ensureSettings(guildId: Snowflake, userId: Snowflake): Promise<void> {
		await database
			.insertInto("Highlight")
			.values({ guild_id: guildId, user_id: userId })
			.onConflict(conflict => conflict.columns(["user_id", "guild_id"]).doNothing())
			.execute();
	}

	/**
	 * Builds a compact pattern-to-subscriber index for one guild snapshot.
	 *
	 * @param highlights The compiled guild subscriptions.
	 * @param patternCount The number of unique guild patterns.
	 * @returns Flat subscriber indexes and the offset of each pattern's range.
	 */
	private static _createPatternSubscriberIndex(
		highlights: readonly IndexedHighlight[],
		patternCount: number
	): { offsets: Uint32Array; subscribers: Uint32Array; orders: Uint8Array } {
		const offsets = new Uint32Array(patternCount + 1);

		for (const highlight of highlights) {
			for (const patternIndex of highlight.patternIndexes) offsets[patternIndex + 1]!++;
		}

		for (let index = 1; index < offsets.length; index++) {
			offsets[index]! += offsets[index - 1]!;
		}

		const subscribers = new Uint32Array(offsets[patternCount]!);
		const orders = new Uint8Array(subscribers.length);
		const cursors = offsets.slice(0, patternCount);

		for (let highlightIndex = 0; highlightIndex < highlights.length; highlightIndex++) {
			const patternIndexes = highlights[highlightIndex]!.patternIndexes;

			for (let order = 0; order < patternIndexes.length; order++) {
				const patternIndex = patternIndexes[order]!;
				const cursor = cursors[patternIndex]!;

				subscribers[cursor] = highlightIndex;
				orders[cursor] = order;
				cursors[patternIndex]!++;
			}
		}

		return { offsets, subscribers, orders };
	}

	/**
	 * Selects only subscriptions connected to patterns matched by the current message.
	 *
	 * @param snapshot The guild snapshot containing native match results and subscriber indexes.
	 */
	private static _selectMatchedSubscribers(snapshot: CachedGuildHighlights): void {
		const selected = snapshot.matchedSubscribers;

		selected.fill(0);

		for (let wordIndex = 0; wordIndex < snapshot.matchedPatterns.length; wordIndex++) {
			let word = snapshot.matchedPatterns[wordIndex]!;

			while (word !== 0) {
				const bit = 31 - Math.clz32(word & -word);
				const patternIndex = (wordIndex << 5) + bit;
				const start = snapshot.patternSubscriberOffsets[patternIndex]!;
				const end = snapshot.patternSubscriberOffsets[patternIndex + 1]!;

				word &= word - 1;

				for (let index = start; index < end; index++) {
					const highlightIndex = snapshot.patternSubscribers[index]!;
					const wordIndex = highlightIndex >>> 5;
					const mask = 1 << (highlightIndex & 31);
					const order = snapshot.patternSubscriberOrders[index]!;

					if (
						(selected[wordIndex]! & mask) === 0 ||
						order < snapshot.matchedSubscriberPatternOrders[highlightIndex]!
					) {
						snapshot.matchedSubscriberPatterns[highlightIndex] = patternIndex;
						snapshot.matchedSubscriberPatternOrders[highlightIndex] = order;
					}

					selected[wordIndex]! |= mask;
				}
			}
		}
	}

	/**
	 * Resolves the channel, thread parent, and category IDs relevant to scope matching.
	 *
	 * @param message The message whose location should be described.
	 * @returns Every location ID that can scope the message.
	 */
	private static _getChannelScopeIds(message: GuildMessage): readonly Snowflake[] {
		const ids: Snowflake[] = [message.channelId];
		const channel = message.channel;

		if (!channel?.isGuildBased() || channel.parentId === null) return ids;

		ids.push(channel.parentId);

		const parent = client.state.channels.peek(channel.parentId);
		if (parent?.isGuildBased() && parent.parentId !== null) ids.push(parent.parentId);

		return ids;
	}

	/**
	 * Checks whether a message location satisfies one subscription's scopes.
	 *
	 * @param highlight The compiled subscription.
	 * @param channelIds The message's channel hierarchy IDs.
	 * @returns Whether the location is eligible to trigger the subscription.
	 */
	private static _isChannelInScope(
		highlight: CompiledHighlight,
		channelIds: readonly Snowflake[]
	): boolean {
		for (const channelId of channelIds) {
			if (highlight.excludedChannelIds.has(channelId)) return false;
		}

		if (highlight.includedChannelIds.size === 0) return true;

		for (const channelId of channelIds) {
			if (highlight.includedChannelIds.has(channelId)) return true;
		}

		return false;
	}

	/**
	 * Applies the subscriber-and-author notification cooldown.
	 *
	 * @param guildId The guild where the match occurred.
	 * @param userId The subscribing member's ID.
	 * @param authorId The message author's ID.
	 * @param duration The configured cooldown in milliseconds.
	 * @returns Whether a notification was already sent inside the cooldown.
	 */
	private static _claimCooldown(
		guildId: Snowflake,
		userId: Snowflake,
		authorId: Snowflake,
		duration: number
	): boolean {
		if (duration === 0) return false;

		const key = `${guildId}:${userId}:${authorId}`;
		const now = Date.now();
		const expiresAt = this._cooldowns.get(key) ?? 0;

		if (expiresAt > now) return true;

		this._cooldowns.delete(key);
		this._cooldowns.set(key, now + duration);

		while (this._cooldowns.size > MaximumCooldowns) {
			const oldest = this._cooldowns.keys().next().value;
			if (oldest === undefined) break;

			this._cooldowns.delete(oldest);
		}

		return false;
	}

	/**
	 * Checks a cooldown without changing its expiry.
	 *
	 * @param guildId The guild where the match occurred.
	 * @param userId The subscribing member's ID.
	 * @param authorId The message author's ID.
	 * @param now The current timestamp shared by this message inspection.
	 * @returns Whether the subscriber-author pair is currently rate limited.
	 */
	private static _hasActiveCooldown(
		guildId: Snowflake,
		userId: Snowflake,
		authorId: Snowflake,
		now: number
	): boolean {
		return (this._cooldowns.get(`${guildId}:${userId}:${authorId}`) ?? 0) > now;
	}

	/**
	 * Checks whether a database value is a recognized scope type.
	 *
	 * @param value The stored numeric value.
	 * @returns Whether the value is a supported scope type.
	 */
	private static _isScopeType(value: number): value is HighlightChannelScopeType {
		return (
			value === HighlightChannelScopeType.Include ||
			value === HighlightChannelScopeType.Exclude
		);
	}
}
