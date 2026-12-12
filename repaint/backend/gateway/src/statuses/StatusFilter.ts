import {
	ActivityType,
	GatewayDispatchEvents,
	PresenceUpdateStatus,
	type GatewayActivity,
	type GatewayDispatchPayload,
	type GatewayGuildCreateDispatch,
	type GatewayPresenceUpdate,
	type GatewayPresenceUpdateDispatch,
	type PresenceUpdateReceiveStatus
} from "@discordjs/core";
import type { GatewayDispatch } from "@repaint/discord-core";

import { STATUS_CHANGED, STATUS_SHOWN } from "./Contract.js";

/**
 * How many statuses pass, and how many are remembered.
 */
export interface StatusLimits {
	/** Statuses a second for one server. */
	readonly serverPerSecond: number;

	/** The most a server may pass at once. */
	readonly serverBurst: number;

	/** Statuses a second for one shard, across its servers. */
	readonly shardPerSecond: number;

	/** Members' statuses remembered for one shard. */
	readonly remembered: number;

	/** How soon after one passed a status taken away is said, in milliseconds. */
	readonly clearWithinMs: number;
}

/**
 * The limits a relay uses.
 */
export const DEFAULT_STATUS_LIMITS: StatusLimits = {
	serverPerSecond: 5,
	serverBurst: 25,
	shardPerSecond: 50,
	remembered: 200_000,
	clearWithinMs: 120_000
};

/**
 * What the filter works with.
 */
export interface StatusFilterDependencies {
	/**
	 * Checks whether a server reads statuses.
	 *
	 * @param guildId The server.
	 * @returns Whether it does.
	 */
	isListed(guildId: string): boolean;

	/**
	 * Reads the clock.
	 *
	 * @returns The time, in milliseconds.
	 */
	now(): number;

	/**
	 * Hears of a failure.
	 *
	 * @param error What went wrong.
	 */
	onError(error: unknown): void;
}

/**
 * Tokens of a rate.
 */
interface Bucket {
	/** The tokens left. */
	tokens: number;

	/** When they were last counted. */
	at: number;
}

/**
 * What a shard's filter remembers.
 */
interface Shard {
	/** Each member's status hash, the least lately seen first. */
	readonly seen: Map<number, number>;

	/** When each member's status was last passed. */
	readonly passed: Map<number, number>;

	/** The shard's rate. */
	readonly bucket: Bucket;
}

/**
 * A custom status, as passed on.
 */
interface CustomStatus {
	/** Its text. */
	readonly state: string;

	/** Its emoji, if any. */
	readonly emoji: { id?: string; name: string; animated?: boolean } | null;
}

/**
 * The hash of no status.
 */
const NO_STATUS = 0;

/**
 * Passes on only new custom statuses of servers that read them, at a bounded rate, cut down to
 * the server, the member, and the status. Presences are left out of member lists. It sees each
 * dispatch of a session once, in order, and must be quick.
 */
export default class StatusFilter {
	/**
	 * What each shard remembers.
	 */
	private readonly _shards = new Map<number, Shard>();

	/**
	 * Each server's rate.
	 */
	private readonly _servers = new Map<string, Bucket>();

	/**
	 * What the filter works with.
	 */
	private readonly _dependencies: StatusFilterDependencies;

	/**
	 * How many statuses pass, and how many are remembered.
	 */
	private readonly _limits: StatusLimits;

	/**
	 * Statuses left out by the rate, by server.
	 */
	private _dropped = new Map<string, number>();

	/**
	 * The bot's own user, kept in member lists.
	 */
	private _botId = "";

	/**
	 * @param dependencies What the filter works with.
	 * @param limits How many statuses pass, and how many are remembered.
	 */
	public constructor(
		dependencies: StatusFilterDependencies,
		limits: StatusLimits = DEFAULT_STATUS_LIMITS
	) {
		this._dependencies = dependencies;
		this._limits = limits;
	}

	/**
	 * Decides what of a dispatch is published.
	 *
	 * @param dispatch The dispatch.
	 * @returns What to publish, or null for nothing.
	 */
	public readonly filter = (dispatch: GatewayDispatch): GatewayDispatchPayload | null => {
		const { packet, shardId } = dispatch;

		try {
			switch (packet.t) {
				case GatewayDispatchEvents.PresenceUpdate:
					return this._presence(packet, this._shard(shardId));
				case GatewayDispatchEvents.Ready:
					this._botId = packet.d.user.id;
					return packet;
				case GatewayDispatchEvents.GuildCreate:
					return this._guild(packet, this._shard(shardId));
				case GatewayDispatchEvents.GuildMembersChunk: {
					const { presences: _presences, ...rest } = packet.d;

					return { ...packet, d: rest };
				}
				default:
					return packet;
			}
		} catch (error) {
			this._dependencies.onError(error);

			// A presence that can't be judged is left out; nothing else is.
			return packet.t === GatewayDispatchEvents.PresenceUpdate ? null : packet;
		}
	};

	/**
	 * Takes the counts of statuses left out.
	 *
	 * @returns The counts, by server.
	 */
	public takeDropped(): Map<string, number> {
		const dropped = this._dropped;

		this._dropped = new Map();

		return dropped;
	}

	/**
	 * Gives back counts that couldn't be written.
	 *
	 * @param counts The counts.
	 */
	public countDropped(counts: Iterable<readonly [string, number]>): void {
		for (const [guildId, count] of counts)
			this._dropped.set(guildId, (this._dropped.get(guildId) ?? 0) + count);
	}

	/**
	 * Judges a presence.
	 *
	 * @param packet The presence.
	 * @param shard Its shard.
	 * @returns What to publish, or null.
	 */
	private _presence(
		packet: GatewayPresenceUpdateDispatch,
		shard: Shard
	): GatewayDispatchPayload | null {
		const presence = packet.d;
		const guildId = presence.guild_id;
		const userId = presence.user.id;

		if (!guildId || !userId || !this._dependencies.isListed(guildId)) return null;
		// Someone offline shows no activities, which says nothing about their status.
		if (presence.status === "offline") return null;

		const key = memberKey(guildId, userId);
		const status = customStatus(presence);
		const before = shard.seen.get(key);
		const now = this._dependencies.now();
		const member = { guildId, userId, online: presence.status };

		if (!status) {
			this._remember(shard, key, NO_STATUS);

			// A status passed a moment ago and taken away is said, once, so it isn't taken to
			// have held.
			return this._isRecent(shard, key, now)
				? this._takeBack(packet, shard, key, member)
				: null;
		}

		const hash = statusHash(status);

		if (before === hash) {
			this._remember(shard, key, hash);
			return null;
		}

		// One the rate refuses isn't remembered, so a later presence offers it again.
		if (!this._take(guildId, shard, now)) {
			this._dropped.set(guildId, (this._dropped.get(guildId) ?? 0) + 1);

			// One passed a moment ago, which this replaces, mustn't be taken to have held.
			if (!this._isRecent(shard, key, now)) return null;

			this._remember(shard, key, NO_STATUS);

			return this._takeBack(packet, shard, key, member);
		}

		this._remember(shard, key, hash);
		this._passed(shard, key, now);

		return cut(packet, member, status, before !== undefined);
	}

	/**
	 * Checks whether a member's status was passed lately.
	 *
	 * @param shard The shard.
	 * @param key The member.
	 * @param now The time.
	 * @returns Whether it was.
	 */
	private _isRecent(shard: Shard, key: number, now: number): boolean {
		const passedAt = shard.passed.get(key);

		return passedAt !== undefined && now - passedAt < this._limits.clearWithinMs;
	}

	/**
	 * Says a status passed lately was taken away.
	 *
	 * @param packet The presence.
	 * @param shard The shard.
	 * @param key The member.
	 * @param member The server, the member, and whether they're online.
	 * @returns What to publish.
	 */
	private _takeBack(
		packet: GatewayPresenceUpdateDispatch,
		shard: Shard,
		key: number,
		member: PresenceMember
	): GatewayDispatchPayload {
		shard.passed.delete(key);

		return cut(packet, member, null, true);
	}

	/**
	 * Remembers the statuses a loading server shows, and takes presences and other members out of
	 * what's published.
	 *
	 * @param packet The server.
	 * @param shard Its shard.
	 * @returns What to publish.
	 */
	private _guild(packet: GatewayGuildCreateDispatch, shard: Shard): GatewayDispatchPayload {
		const guild = packet.d;

		if ("unavailable" in guild && guild.unavailable) return packet;

		if (this._dependencies.isListed(guild.id))
			for (const presence of guild.presences) {
				const userId = presence.user.id;

				if (userId && presence.status !== "offline")
					this._remember(
						shard,
						memberKey(guild.id, userId),
						statusHash(customStatus(presence))
					);
			}

		const kept = new Set([this._botId, ...guild.voice_states.map(state => state.user_id)]);

		return {
			...packet,
			d: {
				...guild,
				presences: [],
				members: guild.members.filter(member => kept.has(member.user.id))
			}
		};
	}

	/**
	 * Gets a shard's memory, made when new.
	 *
	 * @param shardId The shard.
	 * @returns Its memory.
	 */
	private _shard(shardId: number): Shard {
		const known = this._shards.get(shardId);

		if (known) return known;

		const shard: Shard = {
			seen: new Map(),
			passed: new Map(),
			bucket: { tokens: this._limits.shardPerSecond, at: this._dependencies.now() }
		};

		this._shards.set(shardId, shard);

		return shard;
	}

	/**
	 * Remembers a member's status, forgetting the least lately seen past the bound.
	 *
	 * @param shard The shard.
	 * @param key The member.
	 * @param hash Their status's hash.
	 */
	private _remember(shard: Shard, key: number, hash: number): void {
		shard.seen.delete(key);
		shard.seen.set(key, hash);

		const oldest = shard.seen.keys().next();

		if (shard.seen.size > this._limits.remembered && !oldest.done)
			shard.seen.delete(oldest.value);
	}

	/**
	 * Notes a member's status passed.
	 *
	 * @param shard The shard.
	 * @param key The member.
	 * @param now The time.
	 */
	private _passed(shard: Shard, key: number, now: number): void {
		shard.passed.delete(key);
		shard.passed.set(key, now);

		// Only the rate adds to these, so those past their time are few to drop.
		for (const [oldest, at] of shard.passed) {
			if (now - at < this._limits.clearWithinMs) break;

			shard.passed.delete(oldest);
		}
	}

	/**
	 * Takes a token from the server's rate and the shard's.
	 *
	 * @param guildId The server.
	 * @param shard The shard.
	 * @param now The time.
	 * @returns Whether both had one.
	 */
	private _take(guildId: string, shard: Shard, now: number): boolean {
		const { serverBurst, serverPerSecond, shardPerSecond } = this._limits;
		const server = this._servers.get(guildId) ?? { tokens: serverBurst, at: now };

		this._servers.set(guildId, server);
		refill(server, now, serverPerSecond, serverBurst);
		refill(shard.bucket, now, shardPerSecond, shardPerSecond);

		if (server.tokens < 1 || shard.bucket.tokens < 1) return false;

		server.tokens -= 1;
		shard.bucket.tokens -= 1;

		return true;
	}
}

/**
 * A member a presence is about.
 */
interface PresenceMember {
	/** The server. */
	readonly guildId: string;

	/** The member. */
	readonly userId: string;

	/** Whether they're online, and how. */
	readonly online: PresenceUpdateReceiveStatus | undefined;
}

/**
 * Mixes text into a 32-bit hash.
 *
 * @param value The text.
 * @param seed Where to start.
 * @returns The hash.
 */
function mix(value: string, seed: number): number {
	let hash = seed;

	for (let index = 0; index < value.length; index++)
		hash = Math.imul(hash ^ value.charCodeAt(index), 16_777_619);

	return hash >>> 0;
}

/**
 * Keys a member as a number, which costs far less memory than text.
 *
 * @param guildId The server.
 * @param userId The member.
 * @returns The key.
 */
function memberKey(guildId: string, userId: string): number {
	const both = `${guildId}:${userId}`;

	return (mix(both, 2_166_136_261) & 0x1fffff) * 4_294_967_296 + mix(both, 1_540_483_477);
}

/**
 * Finds a presence's custom status.
 *
 * @param presence The presence.
 * @returns The status, or null.
 */
function customStatus(presence: GatewayPresenceUpdate): CustomStatus | null {
	const activity = presence.activities?.find(entry => entry.type === ActivityType.Custom);

	if (!activity) return null;

	const state = activity.state ?? "";
	const emoji = activity.emoji;
	const name = emoji?.name ?? "";

	if (!state && !name) return null;

	return {
		state,
		emoji:
			emoji && name
				? {
						name,
						...(emoji.id ? { id: emoji.id } : {}),
						...(emoji.animated ? { animated: true } : {})
					}
				: null
	};
}

/**
 * Hashes a status, never as no status.
 *
 * @param status The status, or null.
 * @returns The hash.
 */
function statusHash(status: CustomStatus | null): number {
	return status
		? mix(`${status.state}\n${status.emoji?.id ?? ""}\n${status.emoji?.name ?? ""}`, 5381) ||
				1
		: NO_STATUS;
}

/**
 * Cuts a presence down to the server, the member, and their custom status.
 *
 * @param packet The presence.
 * @param member The server, the member, and whether they're online.
 * @param status Their status, or null where it was taken away.
 * @param isChange Whether it replaces another.
 * @returns What to publish.
 */
function cut(
	packet: GatewayPresenceUpdateDispatch,
	member: PresenceMember,
	status: CustomStatus | null,
	isChange: boolean
): GatewayDispatchPayload {
	const activities: GatewayActivity[] = status
		? [
				{
					id: isChange ? STATUS_CHANGED : STATUS_SHOWN,
					name: "Custom Status",
					type: ActivityType.Custom,
					created_at: 0,
					state: status.state,
					...(status.emoji ? { emoji: status.emoji } : {})
				}
			]
		: [];

	return {
		...packet,
		d: {
			guild_id: member.guildId,
			user: { id: member.userId },
			status: member.online ?? PresenceUpdateStatus.Online,
			client_status: {},
			activities
		}
	};
}

/**
 * Refills a rate's tokens for the time passed.
 *
 * @param bucket The rate.
 * @param now The time.
 * @param perSecond Tokens a second.
 * @param most The most held.
 */
function refill(bucket: Bucket, now: number, perSecond: number, most: number): void {
	bucket.tokens = Math.min(
		most,
		bucket.tokens + (Math.max(0, now - bucket.at) / 1_000) * perSecond
	);
	bucket.at = now;
}
