import { EmptyMessageContent } from "@repaint/utils";
import { ContentValue, Image } from "@typesafe-ai/sdk";
import { Embed } from "@repaint/discord-core";
import { CollectedMedia, collectMedia } from "@lib/detection/content/Media.js";
import { ScanJob } from "@lib/detection/content/Scanner.js";

/**
 * The most earlier flagged messages Jev reads, unless a server sends fewer or more.
 */
const DEFAULT_EARLIER_FLAGGED = 5;

/**
 * The longest target content sent to Jev, in characters.
 */
const MAX_TARGET_LENGTH = 4_000;

/**
 * The longest context message content sent to Jev, in characters, unless a server says.
 */
const DEFAULT_CONTEXT_LENGTH = 500;

/**
 * The parts of a message a scan reads.
 */
export interface ContextMessage {
	/** The message. */
	readonly id: string;

	/** Its author. */
	readonly author_id: string;

	/** Its text, or null when it has none. */
	readonly content: string | null;

	/** Its attachments' links. */
	readonly attachment_urls: readonly string[];
}

/**
 * Content a case already flagged. The caller passes only the same member's or channel's, still
 * within content retention, and never from a dismissed case. Withheld content is never stored, so
 * there's none to pass.
 */
export type EarlierFlagged = Pick<ContextMessage, "author_id" | "content">;

/**
 * What Jev reads about one message, as JSON with images where they belong.
 */
export type ScanStateObject = { [key: string]: ContentValue };

/**
 * What surrounds a scanned message.
 */
export interface ScanContext {
	/** The messages the target replies to, nearest first. */
	readonly replyChain?: readonly ContextMessage[];

	/** The earlier channel messages, oldest first. */
	readonly recent?: readonly ContextMessage[];

	/** Earlier flagged content, newest first. */
	readonly earlierFlagged?: readonly EarlierFlagged[];

	/** Image frames of the target's media, in order. */
	readonly media?: readonly Image[];

	/** Whether the target is an edited version of an earlier scan. */
	readonly edited?: boolean;

	/** Whether the target is a member's profile, not a message. */
	readonly isProfile?: boolean;

	/** The server's own limits on the content around the target. */
	readonly limits?: ContextLimits;
}

/**
 * A server's limits on the content sent around a message.
 */
export interface ContextLimits {
	/** The characters sent of each message around it. */
	readonly characters: number;

	/** The most earlier flagged messages sent. */
	readonly earlierFlagged: number;
}

/**
 * Builds what Jev reads about one message: the message, what it replies to, what was said just
 * before it, and earlier flagged content about the same member or channel. Authors are replaced
 * with stable labels, so Jev can follow who said what without getting Discord IDs. The target's
 * author is always `author`.
 *
 * @param target The message being scanned.
 * @param context What surrounds it.
 * @returns The state sent to Jev.
 */
export function buildScanState(target: ContextMessage, context: ScanContext = {}): ScanStateObject {
	const { replyChain = [], recent = [], earlierFlagged = [], media = [] } = context;
	const characters = context.limits?.characters ?? DEFAULT_CONTEXT_LENGTH;
	const earlierLimit = context.limits?.earlierFlagged ?? DEFAULT_EARLIER_FLAGGED;
	const labels = new Map<string, string>([[target.author_id, "author"]]);
	const label = (authorId: string): string => {
		let value = labels.get(authorId);

		if (!value) {
			value = `user_${labels.size}`;
			labels.set(authorId, value);
		}

		return value;
	};
	const describe = (message: ContextMessage): ScanStateObject => ({
		author: label(message.author_id),
		content: shorten(message.content, characters),
		attachments: message.attachment_urls.length
	});

	return {
		target: context.isProfile
			? {
					author: "author",
					// Said as it is, so instructions about profiles can be followed.
					kind: "member profile, not a message",
					content: shorten(target.content, MAX_TARGET_LENGTH),
					...(media.length ? { media: [...media] } : {})
				}
			: {
					author: "author",
					content: shorten(target.content, MAX_TARGET_LENGTH),
					attachments: target.attachment_urls.length,
					edited: context.edited ?? false,
					...(media.length ? { media: [...media] } : {})
				},
		reply_chain: replyChain.map(describe),
		recent_context: recent.filter(message => message.id !== target.id).map(describe),
		earlier_flagged: earlierFlagged
			.flatMap(entry => {
				const content = shorten(entry.content, characters);

				return content ? [{ author: label(entry.author_id), content }] : [];
			})
			.slice(0, earlierLimit)
	};
}

/**
 * Shortens content to a maximum length.
 *
 * @param content The content.
 * @param maxLength The longest it may be.
 * @returns The shortened content, or null when there's none.
 */
function shorten(content: string | null, maxLength: number): string | null {
	if (!content || content === EmptyMessageContent) return null;

	return content.length <= maxLength ? content : `${content.slice(0, maxLength - 1)}…`;
}

/**
 * How many messages are kept per channel by default.
 */
const DEFAULT_PER_CHANNEL = 25;

/**
 * How many channels are kept by default, before the least recently used is dropped.
 */
const DEFAULT_MAX_CHANNELS = 10_000;

/**
 * A message kept as context.
 */
export interface HistoryMessage extends ContextMessage {
	/** The message's channel. */
	readonly channel_id: string;

	/** The author's roles as the message arrived, or null when they weren't known. */
	readonly role_ids?: readonly string[] | null;
}

/**
 * A bounded record of recent messages per channel, kept only for servers that scan. The message
 * cache writes to disk in batches and can't list a channel's recent messages, so context is read
 * from here. Channels are dropped least recently used first once the channel limit is reached.
 * Nothing here survives a restart.
 */
export class ChannelHistory {
	/**
	 * Recent messages by channel, oldest first.
	 */
	private readonly _channels = new Map<string, HistoryMessage[]>();

	/**
	 * How many messages are kept per channel.
	 */
	private readonly _perChannel: number;

	/**
	 * How many channels are kept before the least recently used is dropped.
	 */
	private readonly _maxChannels: number;

	/**
	 * @param perChannel How many messages are kept per channel.
	 * @param maxChannels How many channels are kept before the least recently used is dropped.
	 */
	public constructor(perChannel = DEFAULT_PER_CHANNEL, maxChannels = DEFAULT_MAX_CHANNELS) {
		this._perChannel = perChannel;
		this._maxChannels = maxChannels;
	}

	/**
	 * Finds a message kept as context.
	 *
	 * @param channelId The channel.
	 * @param messageId The message.
	 * @returns The message, or undefined.
	 */
	public find(channelId: string, messageId: string): HistoryMessage | undefined {
		return this._channels.get(channelId)?.find(entry => entry.id === messageId);
	}

	/**
	 * Replaces a message kept as context with its edit, where it's kept.
	 *
	 * @param message The edited message.
	 */
	public replace(message: HistoryMessage): void {
		const messages = this._channels.get(message.channel_id);
		const index = messages?.findIndex(entry => entry.id === message.id) ?? -1;

		if (messages && index >= 0) messages[index] = message;
	}

	/**
	 * Records a message.
	 *
	 * @param message The message.
	 */
	public record(message: HistoryMessage): void {
		const messages = this._channels.get(message.channel_id) ?? [];

		messages.push(message);

		if (messages.length > this._perChannel)
			messages.splice(0, messages.length - this._perChannel);

		this._channels.delete(message.channel_id);
		this._channels.set(message.channel_id, messages);

		if (this._channels.size > this._maxChannels) {
			const oldest = this._channels.keys().next().value;

			if (oldest !== undefined) this._channels.delete(oldest);
		}
	}

	/**
	 * Gets the messages recorded before a message in its channel.
	 *
	 * @param channelId The channel.
	 * @param messageId The message whose predecessors are wanted.
	 * @param limit The most messages to return.
	 * @returns Up to `limit` earlier messages, oldest first. Empty when the message isn't here.
	 */
	public before(channelId: string, messageId: string, limit: number): HistoryMessage[] {
		const messages = this._channels.get(channelId) ?? [];
		const end = messages.findIndex(entry => entry.id === messageId);

		return end < 0 ? [] : messages.slice(Math.max(0, end - limit), end);
	}

	/**
	 * Removes a message, so it's never used as context again.
	 *
	 * @param channelId The channel.
	 * @param messageId The message.
	 */
	public forget(channelId: string, messageId: string): void {
		const messages = this._channels.get(channelId);
		const index = messages?.findIndex(entry => entry.id === messageId) ?? -1;

		if (messages && index >= 0) messages.splice(index, 1);
	}
}

/**
 * The most recent messages watched for late embeds.
 */
const MAX_WATCHED = 10_000;

/**
 * How long a message is watched for late embeds, in milliseconds. Discord adds them within
 * seconds.
 */
const WATCH_MS = 5 * 60_000;

/**
 * A queued message whose embeds may still arrive.
 */
export interface WatchedMessage {
	/** The message's last queued scan. */
	job: ScanJob;

	/** The media already taken to be scanned. */
	readonly urls: Set<string>;

	/** How many of those count toward the limit on one message's media. */
	items: number;

	/** How many pieces of embed media that can't be read are already counted. */
	unreadable: number;
}

/**
 * What an update added to a watched message.
 *
 * - `merged`: it joined the message's scan, which hadn't started.
 * - `follow_up`: it needs a scan of its own. Whoever queues that scan records it on `watched`.
 */
export type LateMedia =
	| { readonly kind: "merged" }
	| { readonly kind: "follow_up"; readonly job: ScanJob; readonly watched: WatchedMessage };

/**
 * A watched message, while it's being taken in and after.
 */
interface WatchEntry {
	/** When watching started, in milliseconds since the epoch. */
	readonly since: number;

	/** Resolves to what's watched, or null when the message wasn't queued. */
	readonly arrival: Promise<WatchedMessage | null>;
}

/**
 * Starts watching a queued message.
 *
 * @param job The message's scan.
 * @param unreadableEmbeds How many pieces of its embed media can't be read.
 * @returns What's watched.
 */
export function watchedMessage(job: ScanJob, unreadableEmbeds: number): WatchedMessage {
	return {
		job,
		urls: new Set(job.media.media.map(item => item.url)),
		items: job.media.media.filter(item => item.source !== "emoji").length,
		unreadable: unreadableEmbeds
	};
}

/**
 * Gets the media embeds hold.
 *
 * @param embeds The embeds.
 * @param limit The most pieces to take.
 * @returns The media, and how many pieces can't be read.
 */
export function embedMedia(embeds: readonly Embed[], limit: number): CollectedMedia {
	return collectMedia({ attachments: [], embeds, stickerItems: [] }, limit);
}

/**
 * Remembers recent queued messages until their embeds have had time to arrive. Discord adds a
 * link's embed, a GIF link's included, in an update after the message arrives, so what an update
 * adds is scanned once, and nothing twice.
 */
export class LateEmbeds {
	/**
	 * The watched messages, oldest first.
	 */
	private readonly _watched = new Map<string, WatchEntry>();

	/**
	 * Watches a message. It must be called before anything is awaited, since the update that adds
	 * an embed can arrive while the message is still being taken in.
	 *
	 * @param messageId The message.
	 * @param arrival Resolves to what's watched, or null when the message isn't queued.
	 * @param now The current time, in milliseconds since the epoch.
	 */
	public watch(
		messageId: string,
		arrival: Promise<WatchedMessage | null>,
		now = Date.now()
	): void {
		const entry: WatchEntry = { since: now, arrival: arrival.catch(() => null) };

		this._watched.set(messageId, entry);

		for (const [id, oldest] of this._watched) {
			if (this._watched.size <= MAX_WATCHED && now - oldest.since < WATCH_MS) break;

			this._watched.delete(id);
		}

		void entry.arrival.then(watched => {
			if (!watched && this._watched.get(messageId) === entry)
				this._watched.delete(messageId);
		});
	}

	/**
	 * Stops watching a message, such as a deleted one.
	 *
	 * @param messageId The message.
	 */
	public forget(messageId: string): void {
		this._watched.delete(messageId);
	}

	/**
	 * Takes the media an update added to a message. Media past the limit on one message's media,
	 * and media that can't be read, is counted as unchecked.
	 *
	 * @param messageId The message.
	 * @param embeds All the message's embeds, as the update has them.
	 * @param limit The most pieces of media, besides emojis, read from one message.
	 * @param now The current time, in milliseconds since the epoch.
	 * @returns What was added, or null when nothing new was or the message isn't watched.
	 */
	public async take(
		messageId: string,
		embeds: readonly Embed[],
		limit: number,
		now = Date.now()
	): Promise<LateMedia | null> {
		const entry = this._watched.get(messageId);

		if (!entry || now - entry.since >= WATCH_MS) return null;

		const watched = await entry.arrival;

		if (!watched) return null;

		// Nothing below waits, so two updates never take the same media.
		const found = embedMedia(embeds, Number.POSITIVE_INFINITY);
		const fresh = found.media.filter(item => !watched.urls.has(item.url));
		const taken = fresh.slice(0, Math.max(0, limit - watched.items));
		const unreadable = Math.max(0, found.unchecked - watched.unreadable);
		const unchecked = unreadable + fresh.length - taken.length;

		if (!taken.length && !unchecked) return null;

		for (const item of fresh) watched.urls.add(item.url);

		watched.items += taken.length;
		watched.unreadable += unreadable;

		const { job } = watched;

		if (!job.started) {
			job.media = {
				media: [...job.media.media, ...taken],
				unchecked: job.media.unchecked + unchecked
			};

			return { kind: "merged" };
		}

		return {
			kind: "follow_up",
			watched,
			job: {
				...job,
				media: { media: taken, unchecked },
				spent: false,
				spentOn: undefined,
				started: false,
				isLate: false,
				isFollowUp: true,
				enqueuedAt: now
			}
		};
	}
}

/**
 * How often one message's edits are scanned at most, in milliseconds.
 */
export const EDIT_WINDOW_MS = 60_000;

/**
 * How often a heated channel's passed-over messages are scanned at most, in milliseconds.
 */
export const HOT_WINDOW_MS = 5 * 60_000;

/**
 * The most passed-over messages scanned at once in a heated channel.
 */
export const HOT_BATCH = 10;

/**
 * How long a passed-over message is held, in milliseconds.
 */
const PASSED_HELD_MS = 10 * 60_000;

/**
 * How long a passed-over message rests before it can be taken, so what made its channel heated is
 * what's looked at.
 */
const PASSED_REST_MS = 10_000;

/**
 * The most messages whose edits are tracked.
 */
const MAX_EDITS = 10_000;

/**
 * The most edits waiting their turn.
 */
const MAX_PENDING = 1_000;

/**
 * The most channels with passed-over messages held.
 */
const MAX_CHANNELS = 500;

/**
 * The most passed-over messages held for one channel.
 */
const MAX_PASSED = 20;

/**
 * A day, in milliseconds.
 */
const DAY_MS = 86_400_000;

/**
 * Where the limits on scanning again are kept in Redis.
 */
const PREFIX = "repaint:detection:rescan";

/**
 * A message's edits, as tracked.
 */
interface Edited<Value> {
	/** When its next edit may be scanned. */
	nextAt: number;

	/** The newest edit waiting its turn, if any. */
	pending: Value | null;
}

/**
 * Lets one message's edits be scanned at most once a minute. An edit within the minute waits its
 * turn rather than being lost, and a newer one replaces it.
 */
export class EditThrottle<Value> {
	/**
	 * Each message's edits, the least lately used first.
	 */
	private readonly _messages = new Map<string, Edited<Value>>();

	/**
	 * How many edits are waiting.
	 */
	private _pending = 0;

	/**
	 * Offers an edit.
	 *
	 * @param key The message.
	 * @param value The edit.
	 * @param now The time, in milliseconds.
	 * @returns The edit to scan now, or null when it waits or there's no room.
	 */
	public offer(key: string, value: Value, now: number): Value | null {
		const known = this._messages.get(key);

		if (!known || (known.nextAt <= now && known.pending === null)) {
			this._messages.delete(key);
			this._messages.set(key, { nextAt: now + EDIT_WINDOW_MS, pending: null });
			this._trim();

			return value;
		}

		if (known.pending === null) {
			if (this._pending >= MAX_PENDING) return null;

			this._pending += 1;
		}

		known.pending = value;

		return null;
	}

	/**
	 * Takes the edits whose turn came, and forgets messages with none waiting.
	 *
	 * @param now The time, in milliseconds.
	 * @returns The edits to scan.
	 */
	public due(now: number): Value[] {
		const values: Value[] = [];

		for (const [key, edited] of this._messages) {
			if (edited.nextAt > now) continue;

			if (edited.pending === null) {
				this._messages.delete(key);
				continue;
			}

			values.push(edited.pending);
			edited.pending = null;
			edited.nextAt = now + EDIT_WINDOW_MS;
			this._pending -= 1;
		}

		return values;
	}

	/**
	 * Forgets a message, as when it's deleted.
	 *
	 * @param key The message.
	 */
	public drop(key: string): void {
		if (this._messages.get(key)?.pending != null) this._pending -= 1;

		this._messages.delete(key);
	}

	/**
	 * Forgets the least lately used message past the bound.
	 */
	private _trim(): void {
		const oldest = this._messages.keys().next();

		if (this._messages.size > MAX_EDITS && !oldest.done) this.drop(oldest.value);
	}
}

/**
 * A passed-over message, and when.
 */
interface Passed {
	/** The message's scan. */
	readonly job: ScanJob;

	/** When it was passed over. */
	readonly at: number;
}

/**
 * Holds what each channel lately passed over, so a channel that turns heated can have it scanned
 * after all.
 */
export class PassedOver {
	/**
	 * Each channel's passed-over messages, by server and channel.
	 */
	private readonly _channels = new Map<string, Passed[]>();

	/**
	 * Holds a passed-over message.
	 *
	 * @param job The message's scan.
	 * @param now The time, in milliseconds.
	 */
	public add(job: ScanJob, now: number): void {
		const key = `${job.guildId}:${job.target.channelId}`;
		const held = (this._channels.get(key) ?? []).filter(
			passed => passed.at > now - PASSED_HELD_MS
		);

		held.push({ job, at: now });

		if (held.length > MAX_PASSED) held.shift();

		this._channels.delete(key);
		this._channels.set(key, held);

		const oldest = this._channels.keys().next();

		if (this._channels.size > MAX_CHANNELS && !oldest.done)
			this._channels.delete(oldest.value);
	}

	/**
	 * Checks whether a channel has passed-over messages ready to take.
	 *
	 * @param guildId The server.
	 * @param channelId The channel.
	 * @param now The time, in milliseconds.
	 * @returns Whether it does.
	 */
	public has(guildId: string, channelId: string, now: number): boolean {
		return (this._channels.get(`${guildId}:${channelId}`) ?? []).some(passed =>
			isRipe(passed, now)
		);
	}

	/**
	 * Takes a channel's newest ready passed-over messages.
	 *
	 * @param guildId The server.
	 * @param channelId The channel.
	 * @param now The time, in milliseconds.
	 * @returns Their scans.
	 */
	public take(guildId: string, channelId: string, now: number): ScanJob[] {
		const key = `${guildId}:${channelId}`;
		const held = this._channels.get(key) ?? [];
		const taken = held.filter(passed => isRipe(passed, now)).slice(-HOT_BATCH);

		this._keep(
			key,
			held.filter(passed => !taken.includes(passed))
		);

		return taken.map(passed => passed.job);
	}

	/**
	 * Forgets a message, as when it's deleted or withheld.
	 *
	 * @param guildId The server.
	 * @param channelId The channel.
	 * @param messageId The message.
	 */
	public drop(guildId: string, channelId: string, messageId: string): void {
		const key = `${guildId}:${channelId}`;
		const held = this._channels.get(key);

		if (held)
			this._keep(
				key,
				held.filter(passed => passed.job.target.messageId !== messageId)
			);
	}

	/**
	 * Forgets messages held too long.
	 *
	 * @param now The time, in milliseconds.
	 */
	public sweep(now: number): void {
		for (const [key, held] of this._channels)
			this._keep(
				key,
				held.filter(passed => passed.at > now - PASSED_HELD_MS)
			);
	}

	/**
	 * Stores a channel's messages, or forgets the channel when none are left.
	 *
	 * @param key The server and channel.
	 * @param held The messages.
	 */
	private _keep(key: string, held: Passed[]): void {
		if (held.length) this._channels.set(key, held);
		else this._channels.delete(key);
	}
}

/**
 * Checks whether a passed-over message rested long enough and isn't too old.
 *
 * @param passed The message.
 * @param now The time, in milliseconds.
 * @returns Whether it's ready.
 */
function isRipe(passed: Passed, now: number): boolean {
	return passed.at <= now - PASSED_REST_MS && passed.at > now - PASSED_HELD_MS;
}

/**
 * The Redis commands the limits use.
 */
export interface LimitStore {
	/**
	 * Adds one to a count.
	 *
	 * @param key The count.
	 * @returns The new count.
	 */
	incr(key: string): Promise<number>;

	/**
	 * Sets when a key expires.
	 *
	 * @param key The key.
	 * @param milliseconds How long from now.
	 * @returns A promise that resolves once it's set.
	 */
	pexpire(key: string, milliseconds: number): Promise<unknown>;

	/**
	 * Sets a key only where it isn't set.
	 *
	 * @param key The key.
	 * @param value Its value.
	 * @param px Says the expiry is in milliseconds.
	 * @param milliseconds How long it lasts.
	 * @param nx Says only where it isn't set.
	 * @returns "OK", or null when it was set already.
	 */
	set(key: string, value: string, px: "PX", milliseconds: number, nx: "NX"): Promise<unknown>;
}

/**
 * The limits on scanning again, shared between workers through Redis. Without Redis nothing is
 * sent again.
 */
export class RescanLimits {
	/**
	 * Where the limits are kept.
	 */
	private readonly _store: LimitStore;

	/**
	 * Hears that the limits couldn't be read.
	 */
	private readonly _onError: (error: unknown, guildId: string) => void;

	/**
	 * @param store Where the limits are kept.
	 * @param onError Hears that the limits couldn't be read.
	 */
	public constructor(store: LimitStore, onError: (error: unknown, guildId: string) => void) {
		this._store = store;
		this._onError = onError;
	}

	/**
	 * Opens a window once: the first to ask gets it, until it closes.
	 *
	 * @param guildId The server.
	 * @param name The window.
	 * @param milliseconds How long it stays shut to others.
	 * @returns Whether this one opened it.
	 */
	public async open(guildId: string, name: string, milliseconds: number): Promise<boolean> {
		try {
			const key = `${PREFIX}:${guildId}:${name}`;

			return (await this._store.set(key, "1", "PX", milliseconds, "NX")) !== null;
		} catch (error) {
			this._onError(error, guildId);

			return false;
		}
	}

	/**
	 * Takes one of a member's rescans for the day.
	 *
	 * @param guildId The server.
	 * @param memberId The member.
	 * @param day The UTC day.
	 * @param limit The most a day.
	 * @returns Whether one was left.
	 */
	public async takeMember(
		guildId: string,
		memberId: string,
		day: string,
		limit: number
	): Promise<boolean> {
		try {
			const key = `${PREFIX}:${guildId}:member:${memberId}:${day}`;
			const taken = await this._store.incr(key);

			if (taken === 1) await this._store.pexpire(key, 2 * DAY_MS);

			return taken <= limit;
		} catch (error) {
			this._onError(error, guildId);

			return false;
		}
	}
}
