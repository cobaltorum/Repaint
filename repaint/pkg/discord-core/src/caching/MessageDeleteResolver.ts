import { AuditLogEvent, type Snowflake } from "@discordjs/core";

import type { AuditLogEntry } from "../structures/audit-logs/index.js";
import type Client from "../Client.js";

/** How long after a deletion the resolver waits for its audit-log entry to arrive. */
const RESOLVE_DELAY_MS = 1_500;

/** How long before a deletion's receipt its entry may be created and still count as created by it. */
const FRESH_BEFORE_MS = 3_000;

/** How long after a deletion's receipt its entry may be created and still count as created by it. */
const FRESH_AFTER_MS = 1_500;

/** How long attribution bookkeeping is kept for an entry. */
const CLAIM_RETENTION_MS = 10 * 60 * 1_000;

/** How many recent message-delete entries a fallback fetch reads. */
const FETCH_LIMIT = 25;

/**
 * Identifies one deleted message whose deleter should be resolved.
 */
export interface ResolveMessageDeleterOptions {
	/**
	 * The ID of the guild containing the message.
	 */
	guildId: Snowflake;

	/**
	 * The ID of the channel containing the message.
	 */
	channelId: Snowflake;

	/**
	 * The ID of the message's author.
	 */
	authorId: Snowflake;

	/**
	 * The time the deletion was received, in milliseconds since the epoch.
	 */
	deletedAt: number;
}

/**
 * The number of deletions already attributed to one audit-log entry.
 */
interface EntryClaim {
	claimed: number;
	seenAt: number;
}

/**
 * An audit-log fetch shared by resolutions in one guild.
 */
interface SharedFetch {
	startedAt: number;
	entries: Promise<AuditLogEntry[] | null>;
}

/**
 * Works out who deleted a message from message-delete audit-log entries.
 *
 * @remarks Discord groups repeated deletions of one author's messages in one channel by the
 * same moderator into a single entry and raises its count. The resolver records how many
 * deletions it has attributed to each entry, so a raised count identifies a grouped deletion.
 * Entries are read from the client's audit-log store first; a REST fetch fills the gaps.
 */
export class MessageDeleteResolver {
	/** Attribution bookkeeping keyed by audit-log entry ID. */
	private readonly _claims = new Map<Snowflake, EntryClaim>();

	/** In-flight audit-log fetches keyed by guild ID. */
	private readonly _fetches = new Map<Snowflake, SharedFetch>();

	/**
	 * The client whose audit-log store and REST access the resolver uses.
	 */
	public readonly client: Client;

	/**
	 * Constructs a resolver for a client.
	 *
	 * @param client The client whose audit-log store and REST access are used.
	 * @returns A new MessageDeleteResolver instance.
	 */
	public constructor(client: Client) {
		this.client = client;
	}

	/**
	 * Resolves who deleted a message.
	 *
	 * @param options The deleted message's location, author, and deletion time.
	 * @returns The deleter's ID, the author's ID when no moderator entry explains the deletion,
	 * or null when the audit log could not be read or the deletion is ambiguous.
	 */
	public async resolve(options: ResolveMessageDeleterOptions): Promise<Snowflake | null> {
		const delay = options.deletedAt + RESOLVE_DELAY_MS - Date.now();
		if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));

		this._prune();

		const cached = this.client.state
			.guildAuditLogEntries(options.guildId)
			.filter(entry => MessageDeleteResolver._matches(entry, options));

		const fromCache = this._claim(cached, options, true);
		if (fromCache) return fromCache;

		const fetched = await this._fetch(options);
		if (!fetched) return null;

		const candidates = fetched.filter(entry =>
			MessageDeleteResolver._matches(entry, options)
		);
		// An unseen entry created long ago already counts this deletion, so nothing can be claimed.
		const ambiguous = candidates.some(
			entry =>
				!this._claims.has(entry.id) && !MessageDeleteResolver._isFresh(entry, options)
		);
		const fromFetch = this._claim(candidates, options, false);
		if (fromFetch) return fromFetch;

		return ambiguous ? null : options.authorId;
	}

	/**
	 * Attributes the deletion to the most recent entry with unattributed deletions.
	 *
	 * @param entries The matching entries to consider.
	 * @param options The deletion being resolved.
	 * @param cached Whether the entries come from the store rather than a fresh fetch.
	 * @returns The executor of the claimed entry, or null when no entry has spare deletions.
	 */
	private _claim(
		entries: readonly AuditLogEntry[],
		options: ResolveMessageDeleterOptions,
		cached: boolean
	): Snowflake | null {
		const sorted = [...entries].sort((a, b) => b.createdTimestamp - a.createdTimestamp);

		for (const entry of sorted) {
			const count = entry.options?.count ?? 1;
			let claim = this._claims.get(entry.id);

			if (!claim) {
				const fresh = MessageDeleteResolver._isFresh(entry, options);
				// A stored count may already be stale: deletions that nobody reported raise it
				// without a gateway event. Only a fetch gives a trustworthy starting count.
				if (cached && !fresh) continue;

				claim = {
					claimed: fresh ? 0 : count,
					seenAt: Date.now()
				};
				this._claims.set(entry.id, claim);
			}

			if (count - claim.claimed <= 0 || !entry.userId) continue;

			claim.claimed++;
			claim.seenAt = Date.now();

			return entry.userId;
		}

		return null;
	}

	/**
	 * Fetches recent message-delete entries, sharing a fetch that started after this deletion
	 * was due to be resolved.
	 *
	 * @param options The deletion being resolved.
	 * @returns The fetched entries, or null when the audit log could not be read.
	 */
	private _fetch(options: ResolveMessageDeleterOptions): Promise<AuditLogEntry[] | null> {
		const existing = this._fetches.get(options.guildId);
		if (existing && existing.startedAt >= options.deletedAt + RESOLVE_DELAY_MS) {
			return existing.entries;
		}

		const shared: SharedFetch = {
			startedAt: Date.now(),
			entries: this.client
				.fetchGuildAuditLog(options.guildId, {
					action_type: AuditLogEvent.MessageDelete,
					limit: FETCH_LIMIT
				})
				.then(auditLog => auditLog.entries)
				.catch(() => null)
				.finally(() => {
					if (this._fetches.get(options.guildId) === shared) {
						this._fetches.delete(options.guildId);
					}
				})
		};

		this._fetches.set(options.guildId, shared);
		return shared.entries;
	}

	/**
	 * Removes attribution bookkeeping that is too old to matter.
	 */
	private _prune(): void {
		const cutoff = Date.now() - CLAIM_RETENTION_MS;

		for (const [id, claim] of this._claims) {
			if (claim.seenAt < cutoff) this._claims.delete(id);
		}
	}

	/**
	 * Checks whether an entry records deletions of the author's messages in the channel.
	 *
	 * @param entry The entry to check.
	 * @param options The deletion being resolved.
	 * @returns Whether the entry can explain the deletion.
	 */
	private static _matches(entry: AuditLogEntry, options: ResolveMessageDeleterOptions): boolean {
		return (
			entry.actionType === AuditLogEvent.MessageDelete &&
			entry.targetId === options.authorId &&
			entry.options?.channelId === options.channelId
		);
	}

	/**
	 * Checks whether an entry was created close enough to the deletion to be created by it.
	 *
	 * @param entry The entry to check.
	 * @param options The deletion being resolved.
	 * @returns Whether the entry is fresh.
	 */
	private static _isFresh(entry: AuditLogEntry, options: ResolveMessageDeleterOptions): boolean {
		return (
			entry.createdTimestamp >= options.deletedAt - FRESH_BEFORE_MS &&
			entry.createdTimestamp <= options.deletedAt + FRESH_AFTER_MS
		);
	}
}
