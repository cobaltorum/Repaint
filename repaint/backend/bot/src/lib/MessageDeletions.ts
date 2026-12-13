import { PermissionFlagsBits, Snowflake } from "@discordjs/core";
import { MessageDeletionSource } from "@repaint/database";
import { client } from "@root/Runtime.js";
import { BotErrorManager } from "@lib/BotErrors.js";

/**
 * Who or what deleted a message, as far as Repaint can tell.
 */
export interface DeletionAttribution {
	/**
	 * How the message was deleted.
	 */
	readonly source: MessageDeletionSource;

	/**
	 * The member or bot who deleted it, when known.
	 */
	readonly actorId: Snowflake | null;
}

/**
 * A deleted message whose deleter should be worked out.
 */
export interface DeletedMessage {
	/**
	 * The guild the message was in.
	 */
	readonly guildId: Snowflake;

	/**
	 * The channel the message was in.
	 */
	readonly channelId: Snowflake;

	/**
	 * The deleted message.
	 */
	readonly messageId: Snowflake;

	/**
	 * The message's author, when known.
	 */
	readonly authorId: Snowflake | null;

	/**
	 * When Repaint heard of the deletion, in milliseconds since the epoch.
	 */
	readonly deletedAt: number;

	/**
	 * Whether Discord reported it as part of a bulk deletion, which the audit log can't tie to
	 * one message.
	 */
	readonly isBulk: boolean;
}

/**
 * A ban that may have purged its target's messages.
 */
interface RecentBan {
	/**
	 * When Repaint heard of the ban, in milliseconds since the epoch.
	 */
	readonly at: number;

	/**
	 * Who banned them, when known.
	 */
	readonly executorId: Snowflake | null;
}

/**
 * A deletion Repaint announced before making it.
 */
interface AnnouncedDeletion {
	/**
	 * Who to name for the deletion.
	 */
	readonly attribution: DeletionAttribution;

	/**
	 * When the announcement stops counting, in milliseconds since the epoch.
	 */
	readonly expiresAt: number;
}

/**
 * How long an announced deletion is remembered.
 */
const ANNOUNCEMENT_LIFETIME_MS = 30_000;

/**
 * How long before a deletion a ban still explains it, since a ban's purge can take a while.
 */
const BAN_PURGE_WINDOW_MS = 60_000;

/**
 * How long after a deletion a ban event may arrive and still explain it.
 */
const BAN_LATE_WINDOW_MS = 10_000;

/**
 * How many announcements and bans are remembered across every guild.
 */
const MAX_REMEMBERED = 10_000;

/**
 * Works out who deleted a message that a report is about. Discord's delete events don't say, so
 * it's put together from what Repaint announced before deleting, the audit log, and recent bans.
 *
 * @remarks A guild's gateway events and Repaint's own deletions in it run on the same worker, so
 * what is remembered here is enough.
 */
export class MessageDeletions {
	/**
	 * Deletions Repaint announced before making them, keyed by message ID.
	 */
	private static readonly _announced = new Map<Snowflake, AnnouncedDeletion>();

	/**
	 * Recent bans keyed by guild and user ID.
	 */
	private static readonly _bans = new Map<string, RecentBan>();

	/**
	 * Recent answers keyed by message ID, so reports and AI Auto Moderation cases about the same
	 * message share one: working it out again would find its audit log entry already claimed.
	 */
	private static readonly _attributed = new Map<
		Snowflake,
		{ readonly result: Promise<DeletionAttribution>; readonly expiresAt: number }
	>();

	/**
	 * Announces deletions Repaint is about to make, which is the only way to tell its own from an
	 * author's.
	 *
	 * @param messageIds The messages about to be deleted.
	 * @param actorId The member deleting them through Repaint, or null when Repaint does by itself.
	 */
	public static announce(messageIds: readonly Snowflake[], actorId: Snowflake | null): void {
		const attribution: DeletionAttribution = actorId
			? { source: MessageDeletionSource.Reviewer, actorId }
			: { source: MessageDeletionSource.Repaint, actorId: null };
		const expiresAt = Date.now() + ANNOUNCEMENT_LIFETIME_MS;

		for (const messageId of messageIds)
			MessageDeletions._remember(MessageDeletions._announced, messageId, {
				attribution,
				expiresAt
			});
	}

	/**
	 * Takes back announced deletions that didn't happen.
	 *
	 * @param messageIds The messages that weren't deleted.
	 */
	public static retract(messageIds: readonly Snowflake[]): void {
		for (const messageId of messageIds) MessageDeletions._announced.delete(messageId);
	}

	/**
	 * Deletes a message after announcing who is deleting it, and takes that back if it fails.
	 *
	 * @param messageId The message.
	 * @param actorId The member deleting it through Repaint, or null when Repaint does by itself.
	 * @param deleteMessage Deletes it.
	 * @returns What deleting it returned.
	 * @throws The deletion's error.
	 */
	public static async deleteAnnounced<Result>(
		messageId: Snowflake,
		actorId: Snowflake | null,
		deleteMessage: () => Promise<Result>
	): Promise<Result> {
		MessageDeletions.announce([messageId], actorId);

		try {
			return await deleteMessage();
		} catch (error) {
			MessageDeletions.retract([messageId]);
			throw error;
		}
	}

	/**
	 * Records a ban, which may purge its target's messages. A ban's event and its audit log entry
	 * arrive in either order, so they count as one ban.
	 *
	 * @param guildId The guild.
	 * @param userId The banned user.
	 * @param executorId Who banned them, when known.
	 */
	public static observeBan(
		guildId: Snowflake,
		userId: Snowflake,
		executorId: Snowflake | null
	): void {
		const key = `${guildId}:${userId}`;
		const known = MessageDeletions._bans.get(key);
		const now = Date.now();
		const isSameBan = known !== undefined && now - known.at <= BAN_PURGE_WINDOW_MS;

		MessageDeletions._remember(MessageDeletions._bans, key, {
			at: isSameBan ? known.at : now,
			executorId: executorId ?? (isSameBan ? known.executorId : null)
		});
	}

	/**
	 * Checks whether Repaint can read a server's audit log, and says so in the Error Log when it can't,
	 * since nothing else would show why deletions go unattributed.
	 *
	 * @param message The deleted message.
	 * @returns Whether the audit log can be read.
	 */
	private static async _canReadAuditLog(message: DeletedMessage): Promise<boolean> {
		const me = await client
			.fetchGuildMember(message.guildId, client.user.id)
			.catch(() => null);

		// Without Repaint's own member, reading the audit log is left to report whether it works.
		if (!me || me.permissions.has(PermissionFlagsBits.ViewAuditLog)) return true;

		BotErrorManager.record({
			code: "audit_log_unreadable",
			guildId: message.guildId,
			operation: "Find who deleted a reported message."
		});

		return false;
	}

	/**
	 * Works out who deleted a message. What Repaint announced comes first, then the audit log, then
	 * a ban of the author. Discord logs neither people deleting their own messages nor a bot
	 * deleting one message, so what nothing else explains was one of those.
	 *
	 * @param message The deleted message.
	 * @returns Who deleted it, as far as Repaint can tell.
	 */
	public static attribute(message: DeletedMessage): Promise<DeletionAttribution> {
		const known = MessageDeletions._attributed.get(message.messageId);

		if (known && known.expiresAt > Date.now()) return known.result;

		const result = MessageDeletions._attribute(message);

		MessageDeletions._remember(MessageDeletions._attributed, message.messageId, {
			result,
			expiresAt: Date.now() + ANNOUNCEMENT_LIFETIME_MS
		});

		return result;
	}

	/**
	 * Works out who deleted a message, without the shared answers.
	 *
	 * @param message The deleted message.
	 * @returns Who deleted it, as far as Repaint can tell.
	 */
	private static async _attribute(message: DeletedMessage): Promise<DeletionAttribution> {
		const announced = MessageDeletions._takeAnnounced(message.messageId);
		if (announced) return announced;

		// The audit log can't tie a bulk deletion to one message.
		const deleterId =
			message.isBulk ||
			!message.authorId ||
			!(await MessageDeletions._canReadAuditLog(message))
				? null
				: await client.resolveMessageDeleter({
						guildId: message.guildId,
						channelId: message.channelId,
						authorId: message.authorId,
						deletedAt: message.deletedAt
					});

		// Repaint may have announced it while the audit log was being read.
		const lateAnnounced = MessageDeletions._takeAnnounced(message.messageId);
		if (lateAnnounced) return lateAnnounced;

		if (deleterId && deleterId !== message.authorId) {
			const deleter = await client.fetchUser(deleterId).catch(() => null);
			const source = deleter?.bot
				? MessageDeletionSource.Bot
				: MessageDeletionSource.Moderator;

			return { source, actorId: deleterId };
		}

		const ban = await MessageDeletions._findBan(message);
		if (ban) return { source: MessageDeletionSource.Ban, actorId: ban.executorId };

		// The audit log was read and named nobody else.
		if (deleterId) return { source: MessageDeletionSource.Author, actorId: null };

		return { source: MessageDeletionSource.Unknown, actorId: null };
	}

	/**
	 * Takes an announced deletion, if one is still current.
	 *
	 * @param messageId The deleted message.
	 * @returns Who Repaint announced, or null.
	 */
	private static _takeAnnounced(messageId: Snowflake): DeletionAttribution | null {
		const announced = MessageDeletions._announced.get(messageId);
		if (!announced) return null;

		MessageDeletions._announced.delete(messageId);
		return announced.expiresAt > Date.now() ? announced.attribution : null;
	}

	/**
	 * Finds a ban of the author that would explain a deletion.
	 *
	 * @param message The deleted message.
	 * @returns The ban, or null when the author wasn't banned around then.
	 */
	private static async _findBan(message: DeletedMessage): Promise<RecentBan | null> {
		if (!message.authorId) return null;

		const recent = MessageDeletions._bans.get(`${message.guildId}:${message.authorId}`);
		const isRecent =
			recent !== undefined &&
			recent.at >= message.deletedAt - BAN_PURGE_WINDOW_MS &&
			recent.at <= message.deletedAt + BAN_LATE_WINDOW_MS;

		if (isRecent) return recent;

		// Someone who is banned can't delete their own messages, so a ban that stands explains it.
		// Any failure means no ban can be confirmed.
		const isBanned = await client.fetchGuildBan(message.guildId, message.authorId).then(
			() => true,
			() => false
		);

		return isBanned ? { at: message.deletedAt, executorId: null } : null;
	}

	/**
	 * Adds to a map that forgets its oldest entry once it's full.
	 *
	 * @param map The map.
	 * @param key The key.
	 * @param value The value.
	 */
	private static _remember<Value>(map: Map<string, Value>, key: string, value: Value): void {
		map.delete(key);
		map.set(key, value);

		if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value!);
	}
}

interface DeletionReservation {
	readonly guildId: string;
	readonly channelId: string;
	readonly messageIds: readonly string[];
	readonly completed: Promise<boolean>;
	readonly resolve: (handled: boolean) => void;
	handled: boolean | null;
	expiresAt: number | null;
}

const DELETION_EVENT_RETENTION_MS = 120_000;

export class MessageDeletionGuard {
	/**
	 * Correlates only exact guild/channel/message IDs, leaving unrelated deletions untouched.
	 */
	private static readonly _reservations = new Map<string, DeletionReservation>();

	/**
	 * Claims deletion events before any REST request starts. Overlapping purges skip owned IDs.
	 *
	 * @param data - The verified deletion scope and candidate message IDs.
	 * @returns A reservation containing only previously unclaimed message IDs.
	 */
	public static reserve(data: {
		guildId: string;
		channelId: string;
		messageIds: readonly string[];
	}): DeletionReservation {
		const messageIds = [...new Set(data.messageIds)].filter(
			messageId => !this._get({ ...data, messageId })
		);
		let resolve!: (handled: boolean) => void;
		const completed = new Promise<boolean>(complete => {
			resolve = complete;
		});
		const reservation: DeletionReservation = {
			guildId: data.guildId,
			channelId: data.channelId,
			messageIds,
			completed,
			resolve,
			handled: null,
			expiresAt: null
		};

		for (const messageId of messageIds) {
			this._reservations.set(this._key({ ...data, messageId }), reservation);
		}

		return reservation;
	}

	/**
	 * Assigns successful purges to their caller, or restores gateway logging after failure.
	 * Successful reservations remain briefly to absorb delayed or repeated gateway deliveries.
	 *
	 * @param data - The completed reservation and whether its caller owns the logging.
	 */
	public static finish(data: { reservation: DeletionReservation; handled: boolean }): void {
		const { reservation, handled } = data;
		if (reservation.handled !== null) return;

		reservation.handled = handled;
		reservation.expiresAt = Date.now() + DELETION_EVENT_RETENTION_MS;
		reservation.resolve(handled);

		if (!handled) {
			this._remove(reservation);
		} else if (reservation.messageIds.length) {
			setTimeout(() => this._remove(reservation), DELETION_EVENT_RETENTION_MS).unref();
		}
	}

	/**
	 * Waits for matching in-flight requests, then returns only externally managed deletions.
	 * Failed requests do not suppress real gateway events, including earlier successful batches.
	 *
	 * @param data - The deletion event's scope and message IDs.
	 * @returns The IDs whose logging and bookkeeping still belong to the gateway handler.
	 */
	public static async filterUnmanaged(data: {
		guildId: string;
		channelId: string;
		messageIds: readonly string[];
	}): Promise<string[]> {
		const tracked = data.messageIds.map(messageId => this._get({ ...data, messageId }));
		const pending = new Set<DeletionReservation>();

		for (const reservation of tracked) {
			if (reservation?.handled === null) pending.add(reservation);
		}

		if (pending.size)
			await Promise.all([...pending].map(reservation => reservation.completed));

		return data.messageIds.filter((_messageId, index) => !tracked[index]?.handled);
	}

	/**
	 * Removes only this reservation's records, preserving any newer claims for the same IDs.
	 */
	private static _remove(reservation: DeletionReservation): void {
		for (const messageId of reservation.messageIds) {
			const key = this._key({ ...reservation, messageId });
			if (this._reservations.get(key) === reservation) this._reservations.delete(key);
		}
	}

	/**
	 * Expires settled reservations even if the event loop delayed their cleanup timer.
	 */
	private static _get(data: {
		guildId: string;
		channelId: string;
		messageId: string;
	}): DeletionReservation | undefined {
		const key = this._key(data);
		const reservation = this._reservations.get(key);
		if (
			!reservation ||
			reservation.expiresAt === null ||
			reservation.expiresAt > Date.now()
		) {
			return reservation;
		}

		this._reservations.delete(key);
		return undefined;
	}

	/**
	 * Keeps identical IDs in different event scopes from sharing ownership.
	 */
	private static _key(data: { guildId: string; channelId: string; messageId: string }): string {
		return `${data.guildId}:${data.channelId}:${data.messageId}`;
	}
}
