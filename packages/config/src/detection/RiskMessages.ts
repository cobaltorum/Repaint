import { DetectionSubjectType } from "@repaint/database";

import { riskKey, riskKind } from "./RiskKinds.js";
import type { RiskSettings } from "./RiskSettings.js";
import type { SignalInput } from "./Signals.js";

/**
 * A second, in milliseconds.
 */
const SECOND_MS = 1_000;

/**
 * A minute, in milliseconds.
 */
const MINUTE_MS = 60 * SECOND_MS;

/**
 * An hour, in milliseconds.
 */
const HOUR_MS = 60 * MINUTE_MS;

/**
 * The most channels counted for one server.
 */
export const MAX_RISK_CHANNELS = 500;

/**
 * The most servers whose channels are counted.
 */
const MAX_RISK_SERVERS = 10_000;

/**
 * How long a quiet channel's counts are kept, in milliseconds.
 */
const IDLE_MS = 30 * MINUTE_MS;

/**
 * The span one traffic slot covers, in milliseconds.
 */
const SLOT_MS = 10 * SECOND_MS;

/**
 * How much each finished minute moves a channel's usual rate.
 */
const SMOOTHING = 0.2;

/**
 * How many minutes a channel is watched before it can spike.
 */
const LEARNING_MINUTES = 5;

/**
 * The most flags remembered for one channel.
 */
const MAX_FLAGS = 1_000;

/**
 * The most messages compared in one channel.
 */
export const MAX_COMPARED = 50;

/**
 * How many characters of each message are compared.
 */
const COMPARED_CHARACTERS = 200;

/**
 * How long a message is compared with later ones, in milliseconds.
 */
const COMPARED_MS = MINUTE_MS;

/**
 * The shortest message compared: short ones are alike without meaning anything.
 */
const SHORTEST_COMPARED = 10;

/**
 * How many changed characters two messages may differ by and still be near-identical.
 */
const MAX_EDITS = 3;

/**
 * A message as Risk Analysis reads it as it arrives. Its text is compared in memory only, and is
 * never kept or sent.
 */
export interface RiskMessage {
	/** The message's ID. */
	readonly id: string;

	/** Its server. */
	readonly guildId: string;

	/** Its channel. */
	readonly channelId: string;

	/** Its author. */
	readonly authorId: string;

	/** Its text. */
	readonly text: string;

	/** How many members and roles it mentions. */
	readonly mentions: number;

	/** Whether it mentions everyone or here. */
	readonly mentionsEveryone: boolean;

	/** When its author joined, in milliseconds since 1970, or null where unknown. */
	readonly authorJoinedAt: number | null;
}

/**
 * Each server's channels' state, kept bounded: a quiet channel is dropped, and so is the channel,
 * and server, used least lately.
 */
class Channels<State> {
	/**
	 * Each server's channels, the least lately used first.
	 */
	private readonly _servers = new Map<string, Map<string, { state: State; usedAt: number }>>();

	/**
	 * Creates a channel's state.
	 */
	private readonly _create: () => State;

	/**
	 * @param create Creates a channel's state.
	 */
	public constructor(create: () => State) {
		this._create = create;
	}

	/**
	 * Gets a channel's state, created afresh when it's new or was quiet too long.
	 *
	 * @param guildId The server.
	 * @param channelId The channel.
	 * @param now The time, in milliseconds.
	 * @returns The state.
	 */
	public get(guildId: string, channelId: string, now: number): State {
		const channels =
			this._servers.get(guildId) ?? new Map<string, { state: State; usedAt: number }>();
		const known = channels.get(channelId);
		const entry =
			known && now - known.usedAt <= IDLE_MS
				? known
				: { state: this._create(), usedAt: now };

		entry.usedAt = now;
		// Put back last, so the first in each map is the least lately used.
		channels.delete(channelId);
		channels.set(channelId, entry);
		this._servers.delete(guildId);
		this._servers.set(guildId, channels);

		for (const [id, other] of channels) {
			if (channels.size <= MAX_RISK_CHANNELS && now - other.usedAt <= IDLE_MS) break;

			channels.delete(id);
		}

		const oldest = this._servers.keys().next();

		if (this._servers.size > MAX_RISK_SERVERS && !oldest.done)
			this._servers.delete(oldest.value);

		return entry.state;
	}

	/**
	 * Counts a server's channels with state.
	 *
	 * @param guildId The server.
	 * @returns How many.
	 */
	public count(guildId: string): number {
		return this._servers.get(guildId)?.size ?? 0;
	}

	/**
	 * Drops each channel whose state, once tidied, holds nothing.
	 *
	 * @param keeps Tidies a channel's state, and says whether anything is left.
	 */
	public prune(keeps: (state: State) => boolean): void {
		for (const [guildId, channels] of this._servers) {
			for (const [channelId, entry] of channels)
				if (!keeps(entry.state)) channels.delete(channelId);

			if (!channels.size) this._servers.delete(guildId);
		}
	}
}

/**
 * Checks a message for a mass mention.
 *
 * @param message The message.
 * @param settings The server's checks.
 * @param now The time.
 * @returns The signal, or null.
 */
export function mentionSignal(
	message: RiskMessage,
	settings: RiskSettings,
	now: Date
): SignalInput | null {
	const { enabled, mentions } = settings.mass_mention;

	if (!enabled || (!message.mentionsEveryone && message.mentions < mentions)) return null;

	return {
		kind: riskKind("mass_mention"),
		subject: { type: DetectionSubjectType.Message, id: message.id },
		memberId: message.authorId,
		channelId: message.channelId,
		confidence: 1,
		evidence: {
			mentions: Math.max(message.mentions, message.mentionsEveryone ? mentions : 0)
		},
		// One for the member in each cooldown, however many such messages they send.
		idempotencyKey: riskKey("mass_mention", message.authorId, now, settings.cooldown_minutes)
	};
}

/**
 * A channel's message rate.
 */
interface Traffic {
	/** Messages in each recent slot, by slot number. */
	slots: Map<number, number>;

	/** The minute being counted. */
	minute: number;

	/** Messages in that minute so far. */
	count: number;

	/** Its usual messages a minute. */
	usual: number;

	/** How many minutes it was watched. */
	minutes: number;
}

/**
 * Notices a channel getting far busier than usual.
 */
export class ChannelTraffic {
	/**
	 * Each channel's rate.
	 */
	private readonly _channels = new Channels<Traffic>(() => ({
		slots: new Map(),
		minute: Number.NaN,
		count: 0,
		usual: 0,
		minutes: 0
	}));

	/**
	 * Counts a message in a channel.
	 *
	 * @param guildId The server.
	 * @param channelId The channel.
	 * @param settings The server's checks.
	 * @param now The time.
	 * @returns The channel's signal while it spikes, or null.
	 */
	public message(
		guildId: string,
		channelId: string,
		settings: RiskSettings,
		now: Date
	): SignalInput | null {
		const {
			enabled,
			messages_per_minute: messagesPerMinute,
			times_usual: timesUsual
		} = settings.channel_spike;

		if (!enabled) return null;

		const at = now.getTime();
		const state = this._channels.get(guildId, channelId, at);

		this._roll(state, Math.floor(at / MINUTE_MS));
		state.count += 1;

		const slot = Math.floor(at / SLOT_MS);
		let lately = 0;

		state.slots.set(slot, (state.slots.get(slot) ?? 0) + 1);

		for (const [number, count] of state.slots)
			if (number <= slot - MINUTE_MS / SLOT_MS) state.slots.delete(number);
			else lately += count;

		const needed = Math.max(messagesPerMinute, Math.ceil(state.usual * timesUsual));

		if (state.minutes < LEARNING_MINUTES || lately < needed) return null;

		return channelSignal("channel_spike", channelId, settings, now, {
			messages: lately,
			usual: Math.round(state.usual)
		});
	}

	/**
	 * Counts a server's channels being watched.
	 *
	 * @param guildId The server.
	 * @returns How many.
	 */
	public count(guildId: string): number {
		return this._channels.count(guildId);
	}

	/**
	 * Works the finished minutes into the usual rate, the quiet ones too. A channel quiet for so
	 * long is dropped before this, so the loop stays short.
	 *
	 * @param state The channel's rate.
	 * @param minute The current minute.
	 */
	private _roll(state: Traffic, minute: number): void {
		if (Number.isNaN(state.minute)) state.minute = minute;

		for (; state.minute < minute; state.minute++) {
			state.usual = state.minutes
				? state.usual * (1 - SMOOTHING) + state.count * SMOOTHING
				: state.count;
			state.minutes += 1;
			state.count = 0;
		}
	}
}

/**
 * Counts the content signals about each channel, to notice a surge.
 */
export class FlagSurges {
	/**
	 * When each channel's recent signals arrived.
	 */
	private readonly _channels = new Channels<{ at: number[] }>(() => ({ at: [] }));

	/**
	 * Counts a content signal in a channel.
	 *
	 * @param guildId The server.
	 * @param channelId The channel.
	 * @param settings The server's checks.
	 * @param now The time.
	 * @returns The channel's signal while they surge, or null.
	 */
	public flag(
		guildId: string,
		channelId: string,
		settings: RiskSettings,
		now: Date
	): SignalInput | null {
		const { enabled, signals, within_minutes: withinMinutes } = settings.flag_surge;

		if (!enabled) return null;

		const at = now.getTime();
		const state = this._channels.get(guildId, channelId, at);

		state.at = state.at.filter(time => time > at - withinMinutes * MINUTE_MS);
		state.at.push(at);

		if (state.at.length > MAX_FLAGS) state.at.shift();
		if (state.at.length < signals) return null;

		return channelSignal("flag_surge", channelId, settings, now, {
			signals: state.at.length,
			minutes: withinMinutes
		});
	}
}

/**
 * Checks whether two texts differ by at most a few inserted, removed, or changed characters. It
 * looks only near the diagonal, so it costs little however long they are.
 *
 * @param first One text.
 * @param second The other.
 * @param edits How many changes are allowed.
 * @returns Whether they're near-identical.
 */
export function isNearIdentical(first: string, second: string, edits = MAX_EDITS): boolean {
	if (first === second) return true;
	if (Math.abs(first.length - second.length) > edits) return false;

	const beyond = edits + 1;
	let before = Array.from({ length: second.length + 1 }, (_, index) => Math.min(index, beyond));

	for (let row = 1; row <= first.length; row++) {
		const current = Array.from({ length: second.length + 1 }, () => beyond);
		const from = Math.max(1, row - edits);
		const to = Math.min(second.length, row + edits);
		let least = beyond;

		if (row <= edits) current[0] = row;

		for (let column = from; column <= to; column++) {
			const changed = first[row - 1] === second[column - 1] ? 0 : 1;
			const value = Math.min(
				(before[column - 1] ?? beyond) + changed,
				(before[column] ?? beyond) + 1,
				(current[column - 1] ?? beyond) + 1,
				beyond
			);

			current[column] = value;
			least = Math.min(least, value);
		}

		if (least > edits && row > edits) return false;

		before = current;
	}

	return (before[second.length] ?? beyond) <= edits;
}

/**
 * Makes a message's text ready to compare: without case, spacing, or marks.
 *
 * @param text The text.
 * @returns The compared text.
 */
export function comparedText(text: string): string {
	return text
		.slice(0, COMPARED_CHARACTERS * 2)
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\p{Letter}\p{Number}]/gu, "")
		.slice(0, COMPARED_CHARACTERS);
}

/**
 * A recent message, as it's compared.
 */
interface Compared {
	/** Its author. */
	readonly authorId: string;

	/** Its compared text. */
	readonly text: string;

	/** When it arrived. */
	readonly at: number;
}

/**
 * Finds recent joiners who post near-identical messages in a channel.
 */
export class CopiedMessages {
	/**
	 * Each channel's recent messages.
	 */
	private readonly _channels = new Channels<{ recent: Compared[] }>(() => ({ recent: [] }));

	/**
	 * Drops the texts too old to be compared, in channels no message has come to since.
	 *
	 * @param now The time, in milliseconds.
	 */
	public sweep(now: number): void {
		this._channels.prune(state => {
			state.recent = state.recent.filter(entry => entry.at > now - COMPARED_MS);

			return state.recent.length > 0;
		});
	}

	/**
	 * Counts a server's channels with a text remembered.
	 *
	 * @param guildId The server.
	 * @returns How many.
	 */
	public count(guildId: string): number {
		return this._channels.count(guildId);
	}

	/**
	 * Compares a message with those other recent joiners just posted in its channel.
	 *
	 * @param message The message.
	 * @param settings The server's checks.
	 * @param now The time.
	 * @returns A signal for each member who posted it, once enough have.
	 */
	public message(message: RiskMessage, settings: RiskSettings, now: Date): SignalInput[] {
		const { enabled, members, joined_within_hours: joinedWithinHours } = settings.copy_paste;
		const at = now.getTime();

		if (
			!enabled ||
			message.authorJoinedAt === null ||
			at - message.authorJoinedAt > joinedWithinHours * HOUR_MS
		)
			return [];

		const text = comparedText(message.text);

		if (text.length < SHORTEST_COMPARED) return [];

		const state = this._channels.get(message.guildId, message.channelId, at);
		const authors = new Set([message.authorId]);

		state.recent = state.recent.filter(entry => entry.at > at - COMPARED_MS);

		for (const entry of state.recent)
			if (!authors.has(entry.authorId) && isNearIdentical(text, entry.text))
				authors.add(entry.authorId);

		state.recent.push({ authorId: message.authorId, text, at });

		if (state.recent.length > MAX_COMPARED) state.recent.shift();
		if (authors.size < members) return [];

		return [...authors].map(authorId => ({
			kind: riskKind("copy_paste"),
			subject: { type: DetectionSubjectType.Member, id: authorId },
			confidence: 1,
			evidence: { members: authors.size },
			related: [...authors]
				.filter(other => other !== authorId)
				.slice(0, 10)
				.map(id => ({ type: DetectionSubjectType.Member, id })),
			idempotencyKey: riskKey("copy_paste", authorId, now, settings.cooldown_minutes)
		}));
	}
}

/**
 * How long a sampled score counts toward a channel's mood, in milliseconds.
 */
const MOOD_MS = HOUR_MS;

/**
 * Notices a channel turning hostile from OpenAI's scores of a sample of its messages. Only the
 * numbers are kept.
 */
export class ChannelMood {
	/**
	 * Each channel's recent scores.
	 */
	private readonly _channels = new Channels<{ scores: { score: number; at: number }[] }>(() => ({
		scores: []
	}));

	/**
	 * Counts one sampled score.
	 *
	 * @param guildId The server.
	 * @param channelId The channel.
	 * @param score The message's hostility, from 0 to 1.
	 * @param settings The server's checks.
	 * @param now The time.
	 * @returns The channel's signal while it's hostile, or null.
	 */
	public sample(
		guildId: string,
		channelId: string,
		score: number,
		settings: RiskSettings,
		now: Date
	): SignalInput | null {
		const { enabled, mean_score: meanScore, messages } = settings.hostile_channel;

		if (!enabled) return null;

		const at = now.getTime();
		const state = this._channels.get(guildId, channelId, at);

		state.scores = [
			...state.scores.filter(entry => entry.at > at - MOOD_MS),
			{ score, at }
		].slice(-messages);

		if (state.scores.length < messages) return null;

		const mean = state.scores.reduce((total, entry) => total + entry.score, 0) / messages;

		return mean >= meanScore
			? channelSignal("hostile_channel", channelId, settings, now, {
					mean_percent: Math.round(mean * 100),
					messages
				})
			: null;
	}
}

/**
 * Makes a signal about a channel.
 *
 * @param check The check.
 * @param channelId The channel.
 * @param settings The server's checks.
 * @param now The time.
 * @param evidence What the check found.
 * @returns The signal.
 */
function channelSignal(
	check: "channel_spike" | "flag_surge" | "hostile_channel",
	channelId: string,
	settings: RiskSettings,
	now: Date,
	evidence: Record<string, unknown>
): SignalInput {
	return {
		kind: riskKind(check),
		subject: { type: DetectionSubjectType.Channel, id: channelId },
		channelId,
		confidence: 1,
		evidence,
		idempotencyKey: riskKey(check, channelId, now, settings.cooldown_minutes)
	};
}
