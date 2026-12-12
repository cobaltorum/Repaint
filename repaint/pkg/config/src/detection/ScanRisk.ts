import type { PickReason } from "./ContentKinds.js";
import { comparedText, isNearIdentical } from "./RiskMessages.js";

/**
 * A minute, in milliseconds.
 */
const MINUTE_MS = 60_000;

/**
 * How soon after it's posted an edit counts as quick, in milliseconds.
 */
export const QUICK_EDIT_MS = MINUTE_MS;

/**
 * A day, in milliseconds.
 */
const DAY_MS = 86_400_000;

/**
 * The most recent messages remembered in one channel.
 */
const MAX_RECENT = 50;

/**
 * The most channels remembered for one server.
 */
const MAX_CHANNELS = 500;

/**
 * The most servers remembered.
 */
const MAX_SERVERS = 10_000;

/**
 * A shouted word: three to eleven capitals standing alone.
 */
const SHOUTED = /(?<![\p{Letter}\p{Number}])\p{Uppercase_Letter}{3,11}(?![\p{Letter}\p{Number}])/u;

/**
 * How many of a channel's latest messages are looked at for shouting.
 */
const SHOUT_WINDOW = 10;

/**
 * How many of them must shout for the channel to be shouting.
 */
const SHOUTS_TO_COUNT = 3;

/**
 * The span a burst is counted over, in milliseconds.
 */
const BURST_MS = 5_000;

/**
 * How many more messages than the span before make a burst.
 */
const BURST_MORE = 5;

/**
 * How many replies to one message make a pile-on.
 */
const PILE_ON = 3;

/**
 * How often old messages are dropped, in milliseconds.
 */
const SWEEP_MS = 10_000;

/**
 * The shortest compared text that counts as copied.
 */
const SHORTEST_COPIED = 10;

/**
 * The lowest risk a priority member's message is rated, so a full queue keeps it.
 */
const PRIORITY_RISK = 0.9;

/**
 * How much channel risk makes a message reach Jev even while the gate holds others back.
 */
const ROUTED_AT = 0.25;

/**
 * A message as the channel pulse reads it. Its text is compared in memory only.
 */
export interface PulseMessage {
	/** Its server. */
	readonly guildId: string;

	/** Its channel. */
	readonly channelId: string;

	/** Its author. */
	readonly authorId: string;

	/** Its text. */
	readonly text: string;

	/** The message it replies to, if any. */
	readonly replyTo: string | null;
}

/**
 * What a channel has just been doing.
 */
export interface ChannelSigns {
	/** Several of its latest messages shout. */
	readonly isShouting: boolean;

	/** Someone else just posted nearly the same text. */
	readonly isCopied: boolean;

	/** It suddenly got busier. */
	readonly isBurst: boolean;

	/** Many reply to the same message. */
	readonly isPileOn: boolean;

	/** A message there was just edited quickly. */
	readonly isEdited: boolean;
}

/**
 * No signs at all.
 */
export const NO_SIGNS: ChannelSigns = {
	isShouting: false,
	isCopied: false,
	isBurst: false,
	isPileOn: false,
	isEdited: false
};

/**
 * A recent message, as the pulse keeps it.
 */
interface Recent {
	/** Its author. */
	readonly authorId: string;

	/** Its compared text. */
	readonly text: string;

	/** Whether it shouts. */
	readonly isShout: boolean;

	/** What it replies to. */
	readonly replyTo: string | null;

	/** When it arrived. */
	readonly at: number;
}

/**
 * What each channel has said in the last minute, in memory and bounded.
 */
export class ChannelPulse {
	/**
	 * Each server's channels' recent messages, the least lately used first.
	 */
	private readonly _servers = new Map<string, Map<string, Recent[]>>();

	/**
	 * When old messages were last dropped.
	 */
	private _sweptAt = 0;

	/**
	 * When each channel last had a quick edit, by server and channel.
	 */
	private readonly _edits = new Map<string, number>();

	/**
	 * Notes a quick edit in a channel the pulse is watching.
	 *
	 * @param guildId The server.
	 * @param channelId The channel.
	 * @param now The time, in milliseconds.
	 */
	public edited(guildId: string, channelId: string, now: number): void {
		if (!this._servers.get(guildId)?.has(channelId)) return;

		const key = `${guildId}:${channelId}`;

		this._edits.delete(key);
		this._edits.set(key, now);

		const oldest = this._edits.keys().next();

		if (this._edits.size > MAX_CHANNELS && !oldest.done) this._edits.delete(oldest.value);
	}

	/**
	 * Drops messages older than a minute, every few seconds at most.
	 *
	 * @param now The time, in milliseconds.
	 */
	public sweep(now: number): void {
		if (now - this._sweptAt < SWEEP_MS) return;

		this._sweptAt = now;

		for (const [key, at] of this._edits) if (at <= now - MINUTE_MS) this._edits.delete(key);

		for (const [guildId, channels] of this._servers) {
			for (const [channelId, recent] of channels) {
				const kept = recent.filter(entry => entry.at > now - MINUTE_MS);

				if (kept.length) channels.set(channelId, kept);
				else channels.delete(channelId);
			}

			if (!channels.size) this._servers.delete(guildId);
		}
	}

	/**
	 * Counts a server's channels with messages remembered.
	 *
	 * @param guildId The server.
	 * @returns How many.
	 */
	public count(guildId: string): number {
		return this._servers.get(guildId)?.size ?? 0;
	}

	/**
	 * Remembers a message, and says what its channel has just been doing.
	 *
	 * @param message The message.
	 * @param now The time, in milliseconds.
	 * @returns The channel's signs.
	 */
	public message(message: PulseMessage, now: number): ChannelSigns {
		const channels = this._servers.get(message.guildId) ?? new Map<string, Recent[]>();
		const recent = (channels.get(message.channelId) ?? []).filter(
			entry => entry.at > now - MINUTE_MS
		);
		const text = comparedText(message.text);
		const isCopied =
			text.length >= SHORTEST_COPIED &&
			recent.some(
				other =>
					other.authorId !== message.authorId && isNearIdentical(text, other.text)
			);

		recent.push({
			authorId: message.authorId,
			text,
			isShout: SHOUTED.test(message.text),
			replyTo: message.replyTo,
			at: now
		});

		if (recent.length > MAX_RECENT) recent.shift();

		this._keep(message.guildId, message.channelId, channels, recent);

		const within = (from: number, to: number): number =>
			recent.filter(other => other.at > now - from && other.at <= now - to).length;

		return {
			isShouting:
				recent.slice(-SHOUT_WINDOW).filter(other => other.isShout).length >=
				SHOUTS_TO_COUNT,
			isCopied,
			isBurst: within(BURST_MS, 0) - within(2 * BURST_MS, BURST_MS) >= BURST_MORE,
			isPileOn:
				message.replyTo !== null &&
				recent.filter(other => other.replyTo === message.replyTo).length >= PILE_ON,
			isEdited:
				(this._edits.get(`${message.guildId}:${message.channelId}`) ?? -Infinity) >
				now - MINUTE_MS
		};
	}

	/**
	 * Stores a channel's messages, dropping the channel and server used least lately past the
	 * bounds.
	 *
	 * @param guildId The server.
	 * @param channelId The channel.
	 * @param channels The server's channels.
	 * @param recent The channel's messages.
	 */
	private _keep(
		guildId: string,
		channelId: string,
		channels: Map<string, Recent[]>,
		recent: Recent[]
	): void {
		channels.delete(channelId);
		channels.set(channelId, recent);

		const oldestChannel = channels.keys().next();

		if (channels.size > MAX_CHANNELS && !oldestChannel.done)
			channels.delete(oldestChannel.value);

		this._servers.delete(guildId);
		this._servers.set(guildId, channels);

		const oldestServer = this._servers.keys().next();

		if (this._servers.size > MAX_SERVERS && !oldestServer.done)
			this._servers.delete(oldestServer.value);
	}
}

/**
 * What a message's risk is rated from.
 */
export interface RiskInputs {
	/** Whether it has media. */
	readonly hasMedia: boolean;

	/** Whether it mentions a reviewer or their role. */
	readonly mentionsModerator: boolean;

	/** What its channel has just been doing. */
	readonly signs: ChannelSigns;

	/** Whether its channel is peaking. */
	readonly isPeaking: boolean;

	/** How long ago its author joined, in milliseconds, or null where unknown. */
	readonly joinedMsAgo: number | null;

	/** Whether its author has had cases confirmed lately. */
	readonly isPriority: boolean;
}

/**
 * Rates how risky a message is, from 0 to 1, so riskier ones are scanned first, and says whether
 * its channel is heated enough that it reaches Jev while the gate holds others back.
 *
 * @param inputs What it's rated from.
 * @returns Its risk, whether it's routed past the gate, and what raised it.
 */
export function rateMessage(inputs: RiskInputs): {
	risk: number;
	isRouted: boolean;
	reasons: PickReason[];
} {
	const channel =
		(inputs.mentionsModerator ? 0.2 : 0) +
		(inputs.signs.isShouting ? 0.1 : 0) +
		(inputs.signs.isCopied ? 0.15 : 0) +
		(inputs.signs.isBurst ? 0.15 : 0) +
		(inputs.signs.isPileOn ? 0.1 : 0) +
		(inputs.signs.isEdited ? 0.1 : 0) +
		(inputs.isPeaking ? 0.25 : 0);
	const risk =
		0.2 +
		channel +
		(inputs.hasMedia ? 0.15 : 0) +
		(inputs.joinedMsAgo !== null && inputs.joinedMsAgo < DAY_MS ? 0.15 : 0) +
		(inputs.isPriority ? 0.4 : 0);

	return {
		risk: Math.min(1, inputs.isPriority ? Math.max(PRIORITY_RISK, risk) : risk),
		isRouted: channel >= ROUTED_AT,
		reasons: reasonsFor(inputs)
	};
}

/**
 * Lists what raised a message's risk, to tell moderators why it was likelier to be scanned.
 *
 * @param inputs What it was rated from.
 * @returns The reasons.
 */
function reasonsFor(inputs: RiskInputs): PickReason[] {
	const applies: readonly (readonly [PickReason, boolean])[] = [
		["priority_member", inputs.isPriority],
		["moderator_mention", inputs.mentionsModerator],
		["shouting", inputs.signs.isShouting],
		["copied", inputs.signs.isCopied],
		["burst", inputs.signs.isBurst],
		["pile_on", inputs.signs.isPileOn],
		["quick_edit", inputs.signs.isEdited],
		["peak", inputs.isPeaking]
	];

	return applies.flatMap(([reason, isApplying]) => (isApplying ? [reason] : []));
}
