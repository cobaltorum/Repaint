/**
 * A minute, in milliseconds.
 */
const MINUTE_MS = 60_000;

/**
 * A day, in milliseconds.
 */
const DAY_MS = 86_400_000;

/**
 * How much each finished minute moves a channel's usual rate.
 */
const RATE_WEIGHT = 0.4;

/**
 * How much faster than an even pace the day's scans may be spent.
 */
const PACE = 2;

/**
 * How much more than its usual rate a channel may be given.
 */
const HEADROOM = 1.5;

/**
 * How far a channel's share moves toward its target each minute, as part of what's available.
 */
const STEP_SHARE = 0.25;

/**
 * How much of a channel's picks and flags is kept each minute.
 */
const FORGETTING = 0.99;

/**
 * The flags every channel is assumed to have, before any are seen.
 */
const PRIOR_FLAGS = 1;

/**
 * The picks every channel is assumed to have, before any are seen.
 */
const PRIOR_PICKS = 20;

/**
 * How much a channel's flags per pick raise its share.
 */
const FLAG_WEIGHT = 10;

/**
 * How much a channel's share of dismissed cases lowers its share.
 */
const FALSE_DISCOUNT = 0.75;

/**
 * How much each message moves a channel's usual risk.
 */
const RISK_WEIGHT = 0.05;

/**
 * The most channels remembered for one server.
 */
const MAX_CHANNELS = 500;

/**
 * The most servers remembered.
 */
const MAX_SERVERS = 10_000;

/**
 * How many quiet minutes before a channel is forgotten.
 */
const IDLE_MINUTES = 30;

/**
 * The scans a server has.
 */
export interface SampleBudget {
	/** Scans a minute. */
	readonly perMinute: number;

	/** Scans a day. */
	readonly perDay: number;
}

/**
 * A message offered to the sampler.
 */
export interface SampleMessage {
	/** Its server. */
	readonly guildId: string;

	/** Its channel. */
	readonly channelId: string;

	/** How risky it's rated, from 0 to 1. */
	readonly risk: number;

	/** Whether its author is a priority member, whose messages are always picked. */
	readonly isPriority: boolean;

	/** The share of its channel's reviewed cases that were dismissed. */
	readonly falseShare: number;
}

/**
 * What a channel posts and what sampling scans of it, a minute.
 */
export interface ChannelShare {
	/** The channel. */
	readonly channelId: string;

	/** Its usual messages a minute. */
	readonly messages: number;

	/** Its scans a minute. */
	readonly scans: number;
}

/**
 * A channel as the sampler knows it.
 */
interface Channel {
	/** Its usual messages a minute. */
	rate: number;

	/** Whether a whole minute of it was counted. */
	isMeasured: boolean;

	/** Messages this minute. */
	count: number;

	/** The scans a minute it's given. */
	share: number;

	/** Its usual risk. */
	risk: number;

	/** Its picks, fading with time. */
	picks: number;

	/** Its flags, fading with time. */
	flags: number;

	/** The share of its reviewed cases that were dismissed. */
	falseShare: number;

	/** The minute it was last used. */
	usedAt: number;
}

/**
 * A server as the sampler knows it.
 */
interface Server {
	/** The minute being counted. */
	minute: number;

	/** Its channels, the least lately used first. */
	readonly channels: Map<string, Channel>;

	/** The UTC day, in days since 1970. */
	day: number;

	/** The scans it used today. */
	spent: number;

	/** The scans a minute it may use now. */
	scans: number;

	/** Its priority members' usual messages a minute. */
	priorityRate: number;

	/** Its priority members' messages this minute. */
	priorityCount: number;
}

/**
 * Shares a busy server's scans among its channels, by their traffic, how often they're flagged,
 * and how often wrongly, and picks messages within each by risk, pacing the day. A priority
 * member's message is always picked. In memory and bounded.
 */
export class Sampler {
	/**
	 * Each server, the least lately used first.
	 */
	private readonly _servers = new Map<string, Server>();

	/**
	 * Draws a number from 0 to 1.
	 */
	private readonly _random: () => number;

	/**
	 * @param random Draws a number from 0 to 1.
	 */
	public constructor(random: () => number = Math.random) {
		this._random = random;
	}

	/**
	 * Decides whether a message is scanned.
	 *
	 * @param message The message.
	 * @param budget The server's scans.
	 * @param now The time, in milliseconds.
	 * @returns Whether it's picked.
	 */
	public pick(message: SampleMessage, budget: SampleBudget, now: number): boolean {
		const server = this._server(message.guildId, now);

		this._roll(server, budget, now);

		const channel = this._channel(server, message);
		const usualRisk = channel.risk;

		channel.count += 1;
		channel.usedAt = server.minute;
		channel.falseShare = message.falseShare;
		channel.risk = usualRisk * (1 - RISK_WEIGHT) + message.risk * RISK_WEIGHT;

		if (message.isPriority) {
			server.priorityCount += 1;
			channel.picks += 1;

			return true;
		}

		// With the day's scans gone, the budget refuses them, and says so itself.
		if (server.spent >= budget.perDay) return true;

		const traffic = Math.max(channel.rate, channel.count);

		if (channel.share >= traffic) {
			channel.picks += 1;

			return true;
		}

		const chance = (channel.share / traffic) * (usualRisk > 0 ? message.risk / usualRisk : 1);
		const isPicked = this._random() < chance;

		if (isPicked) channel.picks += 1;

		return isPicked;
	}

	/**
	 * Notes a flag in a channel, which raises its share.
	 *
	 * @param guildId The server.
	 * @param channelId The channel.
	 */
	public flagged(guildId: string, channelId: string): void {
		const channel = this._servers.get(guildId)?.channels.get(channelId);

		if (channel) channel.flags += 1;
	}

	/**
	 * Notes how many scans a server used today.
	 *
	 * @param guildId The server.
	 * @param scans The scans.
	 * @param now The time, in milliseconds.
	 */
	public spent(guildId: string, scans: number, now: number): void {
		const server = this._server(guildId, now);

		server.day = Math.floor(now / DAY_MS);
		server.spent = scans;
	}

	/**
	 * Lists what each busy channel posts and what sampling scans of it.
	 *
	 * @param guildId The server.
	 * @returns The channels, the busiest first.
	 */
	public shares(guildId: string): ChannelShare[] {
		const channels = this._servers.get(guildId)?.channels ?? new Map<string, Channel>();

		return [...channels]
			.filter(([, channel]) => channel.isMeasured && channel.rate >= 0.5)
			.map(([channelId, channel]) => ({
				channelId,
				messages: channel.rate,
				scans: Math.min(channel.share, channel.rate)
			}))
			.sort((first, second) => second.messages - first.messages);
	}

	/**
	 * Forgets a server, as when it stops sampling.
	 *
	 * @param guildId The server.
	 */
	public forget(guildId: string): void {
		this._servers.delete(guildId);
	}

	/**
	 * Gets a server, created when new, and marks it the most lately used.
	 *
	 * @param guildId The server.
	 * @param now The time, in milliseconds.
	 * @returns The server.
	 */
	private _server(guildId: string, now: number): Server {
		const server = this._servers.get(guildId) ?? {
			minute: -1,
			channels: new Map<string, Channel>(),
			day: Math.floor(now / DAY_MS),
			spent: 0,
			scans: 0,
			priorityRate: 0,
			priorityCount: 0
		};

		this._servers.delete(guildId);
		this._servers.set(guildId, server);

		const oldest = this._servers.keys().next();

		if (this._servers.size > MAX_SERVERS && !oldest.done) this._servers.delete(oldest.value);

		return server;
	}

	/**
	 * Gets a message's channel, created when new, and marks it the most lately used.
	 *
	 * @param server The server.
	 * @param message The message.
	 * @returns The channel.
	 */
	private _channel(server: Server, message: SampleMessage): Channel {
		const channel = server.channels.get(message.channelId) ?? {
			rate: 0,
			isMeasured: false,
			count: 0,
			// A channel nothing is known of has room to be scanned until it's measured.
			share: Math.max(0, server.scans - server.priorityRate) * STEP_SHARE,
			risk: message.risk,
			picks: 0,
			flags: 0,
			falseShare: message.falseShare,
			usedAt: server.minute
		};

		server.channels.delete(message.channelId);
		server.channels.set(message.channelId, channel);

		const oldest = server.channels.keys().next();

		if (server.channels.size > MAX_CHANNELS && !oldest.done)
			server.channels.delete(oldest.value);

		return channel;
	}

	/**
	 * Starts a new day and minute when due: paces what's left of the day's scans, works the
	 * finished minutes into each channel's rate, forgets quiet channels, and shares the scans anew.
	 *
	 * @param server The server.
	 * @param budget Its scans.
	 * @param now The time, in milliseconds.
	 */
	private _roll(server: Server, budget: SampleBudget, now: number): void {
		const day = Math.floor(now / DAY_MS);

		if (day !== server.day) {
			server.day = day;
			server.spent = 0;
		}

		const minute = Math.floor(now / MINUTE_MS);

		if (minute === server.minute) return;

		const passed = server.minute < 0 ? 0 : minute - server.minute;
		const minutesLeft = Math.max(1, ((day + 1) * DAY_MS - now) / MINUTE_MS);

		server.minute = minute;
		server.scans = Math.min(
			budget.perMinute,
			(Math.max(0, budget.perDay - server.spent) * PACE) / minutesLeft
		);

		if (!passed) return;

		const empty = (1 - RATE_WEIGHT) ** (passed - 1);

		server.priorityRate =
			(server.priorityRate * (1 - RATE_WEIGHT) + server.priorityCount * RATE_WEIGHT) *
			empty;
		server.priorityCount = 0;

		for (const [channelId, channel] of server.channels) {
			if (minute - channel.usedAt > IDLE_MINUTES) {
				server.channels.delete(channelId);
				continue;
			}

			channel.rate =
				(channel.isMeasured
					? channel.rate * (1 - RATE_WEIGHT) + channel.count * RATE_WEIGHT
					: channel.count) * empty;
			channel.isMeasured = true;
			channel.count = 0;
			channel.picks *= FORGETTING ** passed;
			channel.flags *= FORGETTING ** passed;
		}

		shareScans(server);
	}
}

/**
 * Shares a server's scans among its channels by weight, each moving a step toward its target.
 * Those that want least for their weight are settled first, so what they leave is shared on.
 *
 * @param server The server.
 */
function shareScans(server: Server): void {
	const available = Math.max(0, server.scans - server.priorityRate);
	const weighed = [...server.channels.values()].map(channel => ({
		channel,
		weight:
			Math.sqrt(Math.max(1, channel.rate)) *
			(1 + (FLAG_WEIGHT * (channel.flags + PRIOR_FLAGS)) / (channel.picks + PRIOR_PICKS)) *
			(1 - FALSE_DISCOUNT * channel.falseShare),
		wants: channel.rate * HEADROOM + 1
	}));
	const step = Math.max(1, available * STEP_SHARE);
	let left = available;
	let weights = weighed.reduce((total, entry) => total + entry.weight, 0);

	weighed.sort((first, second) => first.wants / first.weight - second.wants / second.weight);

	for (const { channel, weight, wants } of weighed) {
		const target = weights > 0 ? Math.min(wants, (left * weight) / weights) : 0;

		left -= target;
		weights -= weight;
		channel.share += Math.max(-step, Math.min(step, target - channel.share));
	}

	const total = weighed.reduce((sum, entry) => sum + entry.channel.share, 0);

	// Steps downward can lag a budget that shrank.
	if (total > available && total > 0)
		for (const { channel } of weighed) channel.share *= available / total;
}
