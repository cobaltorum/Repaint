import { MessageType, PermissionFlagsBits, Snowflake } from "@discordjs/core";
import { AdaptiveSlowmodeSensitivity } from "@repaint/config";
import { Channel, GuildMessage } from "@repaint/discord-core";
import ms from "ms";
import { captureError, truncate } from "@lib/Utils.js";
import { client, database } from "@root/Runtime.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";

/**
 * A guild's adaptive slowmode settings as loaded from its configuration.
 */
type AdaptiveSlowmodeSettings = GuildConfig["data"]["adaptive_slowmode"];

/**
 * A group of channels watched by adaptive slowmode.
 */
type AdaptiveSlowmodeGroup = AdaptiveSlowmodeSettings["groups"][number];

/**
 * The slowmodes automatic groups step through, in seconds.
 */
const SLOWMODE_STEPS = [2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1_800, 3_600, 7_200, 21_600];

/**
 * How many seconds of messages each channel's counter holds.
 */
const COUNTER_SECONDS = 60;

/**
 * The window automatic groups count messages over, in seconds.
 */
const PACE_WINDOW_SECONDS = 10;

/**
 * How many recent authors each channel remembers, which caps how many different people a rule
 * can require.
 */
const RECENT_AUTHORS = 32;

/**
 * The fewest different people a burst needs before an automatic group calls it busy, so one
 * member spamming is left to automod instead of slowing everyone down.
 */
const MINIMUM_AUTHORS = 3;

/**
 * How often a channel's normal pace takes a new sample, in milliseconds.
 */
const PACE_SAMPLE_MS = 60_000;

/**
 * How many minutes of samples a channel needs before its normal pace is trusted.
 */
const PACE_WARM_UP_SAMPLES = 10;

/**
 * How much each new sample moves the normal pace, which roughly averages the last 30 minutes.
 */
const PACE_SMOOTHING = 2 / 31;

/**
 * How long an automatic group's trigger must hold before Repaint raises slowmode, in milliseconds.
 */
const SUSTAIN_MS = 3_000;

/**
 * How long an automatic group waits after raising slowmode before raising it again, in
 * milliseconds. Thresholds apply as soon as they match.
 */
const RAISE_COOLDOWN_MS = 10_000;

/**
 * How often a channel is checked as messages arrive, at most, in milliseconds.
 */
const CHECK_INTERVAL_MS = 1_000;

/**
 * How often raised channels are checked for calm, in milliseconds.
 */
const LOWER_INTERVAL_MS = 5_000;

/**
 * How long a channel Repaint hasn't raised can go without messages before it is forgotten.
 */
const IDLE_MS = 6 * 60 * 60 * 1_000;

/**
 * How many times its normal pace a channel must reach to trigger, by sensitivity.
 */
const SENSITIVITY_MULTIPLIERS: Readonly<Record<AdaptiveSlowmodeSensitivity, number>> = {
	Low: 4,
	Normal: 3,
	High: 2
};

/**
 * Members with any of these permissions aren't slowed by slowmode, so their messages aren't
 * counted.
 */
const EXEMPT_PERMISSIONS = PermissionFlagsBits.ManageMessages | PermissionFlagsBits.ManageChannels;

/**
 * Counts a channel's messages for each of the last 60 seconds. Memory stays fixed however busy
 * the channel gets, and counts are exact for any window up to 60 seconds.
 */
class MessageCounter {
	/**
	 * Messages per second, indexed by the second modulo the counter's length.
	 */
	private readonly _seconds = new Uint16Array(COUNTER_SECONDS);

	/**
	 * The latest second written, in seconds since the epoch.
	 */
	private _second = Math.floor(Date.now() / 1_000);

	/**
	 * The latest second written, in milliseconds since the epoch.
	 */
	public get latest(): number {
		return this._second * 1_000;
	}

	/**
	 * Counts one message.
	 *
	 * @param now The current time, in milliseconds since the epoch.
	 */
	public increment(now: number): void {
		const index = this._advance(now);

		if (this._seconds[index]! < 0xffff) this._seconds[index]!++;
	}

	/**
	 * Counts the messages within a window ending now.
	 *
	 * @param seconds The window, in seconds, up to 60.
	 * @param now The current time, in milliseconds since the epoch.
	 * @returns How many messages were counted.
	 */
	public count(seconds: number, now: number): number {
		const index = this._advance(now);
		let total = 0;

		for (let offset = 0; offset < seconds; offset++)
			total += this._seconds[(index - offset + COUNTER_SECONDS) % COUNTER_SECONDS]!;

		return total;
	}

	/**
	 * Clears the seconds that passed without a message.
	 *
	 * @param now The current time, in milliseconds since the epoch.
	 * @returns The index of the current second.
	 */
	private _advance(now: number): number {
		const second = Math.floor(now / 1_000);
		const skipped = Math.min(second - this._second, COUNTER_SECONDS);

		for (let offset = 1; offset <= skipped; offset++)
			this._seconds[(this._second + offset) % COUNTER_SECONDS] = 0;

		this._second = Math.max(second, this._second);
		return this._second % COUNTER_SECONDS;
	}
}

/**
 * Remembers who sent a channel's last 32 counted messages, in a fixed array that never grows.
 */
class RecentAuthors {
	/**
	 * Author IDs, oldest overwritten first.
	 */
	private readonly _ids = new BigUint64Array(RECENT_AUTHORS);

	/**
	 * Where the next author is written.
	 */
	private _next = 0;

	/**
	 * How many authors are remembered, up to the array's length.
	 */
	private _size = 0;

	/**
	 * Remembers a message's author.
	 *
	 * @param authorId The author's ID.
	 */
	public add(authorId: Snowflake): void {
		this._ids[this._next] = BigInt(authorId);
		this._next = (this._next + 1) % RECENT_AUTHORS;
		this._size = Math.min(this._size + 1, RECENT_AUTHORS);
	}

	/**
	 * Counts the different people among the latest messages.
	 *
	 * @param messages How many of the latest messages to look at, such as those within a window.
	 * @returns How many different people sent them, looking at up to 32 messages.
	 */
	public distinct(messages: number): number {
		const latest = Math.min(messages, this._size);
		const seen = new Set<bigint>();

		for (let offset = 1; offset <= latest; offset++)
			seen.add(this._ids[(this._next - offset + RECENT_AUTHORS) % RECENT_AUTHORS]!);

		return seen.size;
	}
}

/**
 * A slowmode Repaint raised and will lower again.
 */
interface RaisedSlowmode {
	/**
	 * The slowmode before Repaint raised it, in seconds.
	 */
	readonly originalSeconds: number;

	/**
	 * The slowmode Repaint last set, in seconds.
	 */
	currentSeconds: number;

	/**
	 * When Repaint last changed the slowmode, in milliseconds since the epoch.
	 */
	changedAt: number;
}

/**
 * A channel adaptive slowmode is watching.
 */
interface WatchedChannel {
	/**
	 * The guild that owns the channel.
	 */
	readonly guildId: Snowflake;

	/**
	 * The channel's recent messages.
	 */
	readonly counter: MessageCounter;

	/**
	 * Who sent the channel's latest messages.
	 */
	readonly authors: RecentAuthors;

	/**
	 * About how many messages the channel normally gets in 10 seconds.
	 */
	pace: number;

	/**
	 * How many minutes the normal pace has sampled.
	 */
	paceSamples: number;

	/**
	 * When the normal pace was last sampled, in milliseconds since the epoch.
	 */
	sampledAt: number;

	/**
	 * When the channel was last checked as messages arrived, in milliseconds since the epoch.
	 */
	checkedAt: number;

	/**
	 * When an automatic group's trigger started holding, or null when it isn't.
	 */
	busySince: number | null;

	/**
	 * When the channel became calm, or null when it isn't.
	 */
	calmSince: number | null;

	/**
	 * The slowmode Repaint raised, or null when Repaint isn't managing it.
	 */
	raised: RaisedSlowmode | null;

	/**
	 * Whether Repaint is changing the slowmode right now.
	 */
	changing: boolean;
}

/**
 * How busy a channel is, measured against its group's settings.
 */
interface Assessment {
	/**
	 * How many messages were counted.
	 */
	readonly count: number;

	/**
	 * How many different people sent them, looking at up to the latest 32.
	 */
	readonly authorCount: number;

	/**
	 * The window they were counted over, in seconds.
	 */
	readonly windowSeconds: number;

	/**
	 * The slowmode the group wants now, in seconds, or null when the channel isn't busy.
	 */
	readonly target: number | null;

	/**
	 * Whether the channel is calm enough to lower slowmode.
	 */
	readonly calm: boolean;

	/**
	 * What the messages crossed, for the audit log, such as "over 3 times this channel's normal
	 * pace of about 6 messages per 10 seconds".
	 */
	readonly cause: string;

	/**
	 * The channel's normal pace, or null for groups using thresholds.
	 */
	readonly pace: number | null;
}

/**
 * Raises slowmode when watched channels get busy and lowers it step by step once they calm down.
 *
 * @remarks Counting happens in memory and never touches the database. Only the channels Repaint
 * raised are stored, so it can lower them again after a restart.
 */
export class AdaptiveSlowmodeManager {
	/**
	 * The channels being watched, keyed by channel ID.
	 */
	private static readonly _channels = new Map<Snowflake, WatchedChannel>();

	/**
	 * Each configuration's groups keyed by channel ID, kept for as long as the configuration.
	 */
	private static readonly _groups = new WeakMap<
		AdaptiveSlowmodeSettings,
		ReadonlyMap<Snowflake, AdaptiveSlowmodeGroup>
	>();

	/**
	 * The timer that lowers calm channels, once started.
	 */
	private static _timer: NodeJS.Timeout | null = null;

	/**
	 * Whether a pass over raised channels is running.
	 */
	private static _lowering = false;

	/**
	 * Loads the channels Repaint raised before a restart and starts lowering calm channels.
	 *
	 * @returns A promise that resolves once the raised channels are loaded.
	 */
	public static async start(): Promise<void> {
		if (AdaptiveSlowmodeManager._timer) return;

		AdaptiveSlowmodeManager._timer = setInterval(() => {
			void AdaptiveSlowmodeManager._lowerCalmChannels().catch((error: unknown) => {
				captureError(error, "Lower adaptive slowmodes.");
			});
		}, LOWER_INTERVAL_MS).unref();

		const rows = await database.selectFrom("AdaptiveSlowmode").selectAll().execute();
		const now = Date.now();

		for (const row of rows) {
			const channel = AdaptiveSlowmodeManager._watch(row.guild_id, row.channel_id, now);

			channel.raised = {
				originalSeconds: row.original_seconds,
				currentSeconds: row.current_seconds,
				changedAt: row.changed_at.getTime()
			};
		}
	}

	/**
	 * Counts a message and raises its channel's slowmode when the channel is busy.
	 *
	 * @param message The message that was sent.
	 * @param config The message's guild configuration.
	 */
	public static handleMessage(message: GuildMessage, config: GuildConfig): void {
		const group = AdaptiveSlowmodeManager._group(config, message.channelId);

		if (!group || !AdaptiveSlowmodeManager._isCounted(message)) return;

		const now = Date.now();
		const channel = AdaptiveSlowmodeManager._watch(message.guildId, message.channelId, now);

		channel.counter.increment(now);
		channel.authors.add(message.author.id);

		if (channel.changing || now - channel.checkedAt < CHECK_INTERVAL_MS) return;

		channel.checkedAt = now;

		void AdaptiveSlowmodeManager._check(message.channelId, channel, group, config, now).catch(
			(error: unknown) => {
				captureError(error, "Raise an adaptive slowmode.", {
					guildId: message.guildId,
					channelId: message.channelId
				});
			}
		);
	}

	/**
	 * Stops managing a channel when someone changes a slowmode Repaint raised.
	 *
	 * @param channel The channel after the update.
	 * @returns A promise that resolves once the change is handled.
	 */
	public static async handleChannelUpdate(channel: Channel): Promise<void> {
		const watched = AdaptiveSlowmodeManager._channels.get(channel.id);
		const raised = watched?.raised;

		// While Repaint changes the slowmode, the update is its own.
		if (!raised || watched.changing || !channel.isGuildBased()) return;

		const seconds = AdaptiveSlowmodeManager._slowmodeOf(channel);
		if (seconds === null || seconds === raised.currentSeconds) return;

		watched.raised = null;
		watched.calmSince = null;

		await database
			.deleteFrom("AdaptiveSlowmode")
			.where("channel_id", "=", channel.id)
			.execute();
	}

	/**
	 * Raises a channel's slowmode when its group says the channel is busy.
	 */
	private static async _check(
		channelId: Snowflake,
		channel: WatchedChannel,
		group: AdaptiveSlowmodeGroup,
		config: GuildConfig,
		now: number
	): Promise<void> {
		const current = AdaptiveSlowmodeManager._currentSlowmode(channelId);
		if (current === null) return;

		const assessment = AdaptiveSlowmodeManager._assess(channel, group, current, now);

		if (assessment.target === null) {
			channel.busySince = null;
			return;
		}

		// A burst has to last a few seconds before an automatic group calls it busy.
		if (group.type === "Automatic") {
			channel.busySince ??= now;
			if (now - channel.busySince < SUSTAIN_MS) return;
		}

		if (assessment.target <= current) return;

		// Automatic groups step up gradually. A threshold applies as soon as it matches.
		if (
			group.type === "Automatic" &&
			channel.raised &&
			now - channel.raised.changedAt < RAISE_COOLDOWN_MS
		)
			return;

		await AdaptiveSlowmodeManager._raise({
			channelId,
			channel,
			group,
			config,
			assessment,
			target: assessment.target,
			current,
			now
		});
	}

	/**
	 * Raises a channel's slowmode, records it, and sends the notice and log.
	 */
	private static async _raise(data: {
		channelId: Snowflake;
		channel: WatchedChannel;
		group: AdaptiveSlowmodeGroup;
		config: GuildConfig;
		assessment: Assessment;
		target: number;
		current: number;
		now: number;
	}): Promise<void> {
		const { channelId, channel, assessment, target, current, now } = data;
		const isFirstRaise = channel.raised === null;
		const originalSeconds = channel.raised?.originalSeconds ?? current;
		const changed = await AdaptiveSlowmodeManager._setSlowmode(
			channel,
			channelId,
			target,
			auditReason(
				data.group,
				`${assessment.count} messages from ${assessment.authorCount} different ${assessment.authorCount === 1 ? "person" : "people"} in the last ${assessment.windowSeconds} seconds, ${assessment.cause}. Slowmode raised from ${describeSlowmode(current)} to ${describeSlowmode(target)}; it goes back down once the channel calms down.`
			)
		);

		if (!changed) return;

		channel.raised = { originalSeconds, currentSeconds: target, changedAt: now };
		channel.busySince = null;
		channel.calmSince = null;

		await database
			.insertInto("AdaptiveSlowmode")
			.values({
				channel_id: channelId,
				guild_id: channel.guildId,
				original_seconds: originalSeconds,
				current_seconds: target
			})
			.onConflict(conflict =>
				conflict
					.column("channel_id")
					.doUpdateSet({ current_seconds: target, changed_at: new Date(now) })
			)
			.execute();

		const variables = {
			...changeVariables(channelId, data.group, target, current, originalSeconds),
			message_count: assessment.count,
			author_count: assessment.authorCount,
			window_seconds: assessment.windowSeconds,
			normal_pace: assessment.pace === null ? null : Math.round(assessment.pace)
		};

		if (isFirstRaise)
			AdaptiveSlowmodeManager._notify(
				data.config,
				channelId,
				data.config.render("adaptive_slowmode.raised", variables)
			);
	}

	/**
	 * Lowers each raised channel one step once it has been calm for the calm period.
	 *
	 * @returns A promise that resolves once every raised channel is checked.
	 */
	private static async _lowerCalmChannels(): Promise<void> {
		if (AdaptiveSlowmodeManager._lowering) return;

		AdaptiveSlowmodeManager._lowering = true;

		try {
			for (const [channelId, channel] of AdaptiveSlowmodeManager._channels) {
				const now = Date.now();

				if (!channel.raised) {
					if (now - channel.counter.latest > IDLE_MS)
						AdaptiveSlowmodeManager._channels.delete(channelId);

					continue;
				}

				// Another process owns guilds this one doesn't have.
				if (channel.changing || !client.state.guilds.get(channel.guildId)) continue;

				await AdaptiveSlowmodeManager._lowerIfCalm(channelId, channel, now).catch(
					(error: unknown) => {
						captureError(error, "Lower an adaptive slowmode.", {
							guildId: channel.guildId,
							channelId
						});
					}
				);
			}
		} finally {
			AdaptiveSlowmodeManager._lowering = false;
		}
	}

	/**
	 * Lowers a raised channel one step when it has been calm for long enough, or straight back
	 * to its original slowmode when it left adaptive slowmode.
	 */
	private static async _lowerIfCalm(
		channelId: Snowflake,
		channel: WatchedChannel,
		now: number
	): Promise<void> {
		const raised = channel.raised!;
		const config = await ConfigManager.getGuildConfig(channel.guildId);
		const group = AdaptiveSlowmodeManager._group(config, channelId);
		const calmPeriod = config.data.adaptive_slowmode.calm_period_ms;
		let target = raised.originalSeconds;

		if (group) {
			const assessment = AdaptiveSlowmodeManager._assess(
				channel,
				group,
				raised.currentSeconds,
				now
			);

			if (!assessment.calm) {
				channel.calmSince = null;
				return;
			}

			channel.calmSince ??= now;

			const calmFor = now - Math.max(channel.calmSince, raised.changedAt);
			if (calmFor < calmPeriod) return;

			target = stepDown(raised.currentSeconds, raised.originalSeconds);
		}

		const changed = await AdaptiveSlowmodeManager._setSlowmode(
			channel,
			channelId,
			target,
			lowerReason(group, raised, target, calmPeriod)
		);

		if (!changed) return;

		const previous = raised.currentSeconds;
		const isRestored = target === raised.originalSeconds;

		if (isRestored) {
			channel.raised = null;
			await database
				.deleteFrom("AdaptiveSlowmode")
				.where("channel_id", "=", channelId)
				.execute();
		} else {
			raised.currentSeconds = target;
			raised.changedAt = now;
			await database
				.updateTable("AdaptiveSlowmode")
				.set({ current_seconds: target, changed_at: new Date(now) })
				.where("channel_id", "=", channelId)
				.execute();
		}

		channel.calmSince = null;

		const variables = changeVariables(
			channelId,
			group,
			target,
			previous,
			raised.originalSeconds
		);

		if (isRestored && group)
			AdaptiveSlowmodeManager._notify(
				config,
				channelId,
				config.render("adaptive_slowmode.restored", variables)
			);
	}

	/**
	 * Measures how busy a channel is against its group's settings.
	 *
	 * @param channel The watched channel.
	 * @param group The channel's group.
	 * @param current The channel's slowmode now, in seconds.
	 * @param now The current time, in milliseconds since the epoch.
	 * @returns The assessment.
	 */
	private static _assess(
		channel: WatchedChannel,
		group: AdaptiveSlowmodeGroup,
		current: number,
		now: number
	): Assessment {
		if (group.type === "Thresholds") {
			let winner: {
				count: number;
				authorCount: number;
				windowSeconds: number;
				target: number;
				cause: string;
			} | null = null;

			for (const trigger of group.triggers) {
				const windowSeconds = trigger.window_ms / 1_000;
				const count = channel.counter.count(windowSeconds, now);
				const target = trigger.slowmode_ms / 1_000;

				if (count < trigger.messages || (winner && target <= winner.target)) continue;

				// The latest messages are the ones within the window.
				const authorCount = channel.authors.distinct(count);
				if (authorCount >= trigger.authors)
					winner = {
						count,
						authorCount,
						windowSeconds,
						target,
						cause: `reaching the threshold of ${trigger.messages} messages from at least ${trigger.authors} ${trigger.authors === 1 ? "person" : "people"} within ${windowSeconds} seconds`
					};
			}

			return {
				count: winner?.count ?? 0,
				authorCount: winner?.authorCount ?? 0,
				windowSeconds: winner?.windowSeconds ?? 0,
				target: winner?.target ?? null,
				calm: winner === null,
				cause: winner?.cause ?? "",
				pace: null
			};
		}

		AdaptiveSlowmodeManager._samplePace(channel, now);

		const count = channel.counter.count(PACE_WINDOW_SECONDS, now);
		const trigger =
			channel.paceSamples < PACE_WARM_UP_SAMPLES
				? group.minimum_messages
				: Math.max(
						group.minimum_messages,
						Math.ceil(channel.pace * SENSITIVITY_MULTIPLIERS[group.sensitivity])
					);

		const authorCount = count >= trigger ? channel.authors.distinct(count) : 0;

		return {
			count,
			authorCount,
			windowSeconds: PACE_WINDOW_SECONDS,
			target:
				count >= trigger && authorCount >= MINIMUM_AUTHORS
					? stepUp(current, group.maximum_slowmode_ms / 1_000)
					: null,
			// Calm sits well under the trigger, so slowmode doesn't bounce around one line.
			calm: count < trigger / 2,
			cause:
				channel.paceSamples < PACE_WARM_UP_SAMPLES
					? `reaching the group's minimum of ${group.minimum_messages} messages from at least ${MINIMUM_AUTHORS} people (Repaint is still learning this channel's normal pace)`
					: `over ${SENSITIVITY_MULTIPLIERS[group.sensitivity]} times this channel's normal pace of about ${Math.round(channel.pace)} messages per 10 seconds`,
			pace: channel.paceSamples < PACE_WARM_UP_SAMPLES ? null : channel.pace
		};
	}

	/**
	 * Updates a channel's normal pace once a minute. Busy and raised minutes are skipped, so a
	 * spike never becomes the channel's normal.
	 *
	 * @param channel The watched channel.
	 * @param now The current time, in milliseconds since the epoch.
	 */
	private static _samplePace(channel: WatchedChannel, now: number): void {
		const minutes = Math.floor((now - channel.sampledAt) / PACE_SAMPLE_MS);
		if (minutes < 1) return;

		channel.sampledAt += minutes * PACE_SAMPLE_MS;

		if (channel.raised || channel.busySince !== null) return;

		const latest =
			channel.counter.count(COUNTER_SECONDS, now) /
			(COUNTER_SECONDS / PACE_WINDOW_SECONDS);

		// Minutes older than the counter had no messages, so they sample as zero.
		for (let minute = Math.min(minutes, 60); minute >= 1; minute--) {
			channel.paceSamples++;

			// An even average while there are few samples, so early values aren't skewed toward zero.
			const weight = Math.max(PACE_SMOOTHING, 1 / channel.paceSamples);

			channel.pace += ((minute === 1 ? latest : 0) - channel.pace) * weight;
		}
	}

	/**
	 * Changes a channel's slowmode.
	 *
	 * @returns Whether the slowmode changed.
	 */
	private static async _setSlowmode(
		channel: WatchedChannel,
		channelId: Snowflake,
		seconds: number,
		reason: string
	): Promise<boolean> {
		channel.changing = true;

		try {
			await client.editChannel(channelId, { rate_limit_per_user: seconds }, { reason });
			return true;
		} catch (error) {
			captureError(error, "Change a channel's adaptive slowmode.", {
				guildId: channel.guildId,
				channelId
			});
			return false;
		} finally {
			channel.changing = false;
		}
	}

	/**
	 * Sends a notice to a channel in the background.
	 */
	private static _notify(
		config: GuildConfig,
		channelId: Snowflake,
		response: ReturnType<GuildConfig["render"]>
	): void {
		if (response.status !== "ready") return;

		void client.createChannelMessage(channelId, response.body).catch((error: unknown) => {
			captureError(error, "Send an adaptive slowmode notice.", {
				guildId: config.id,
				channelId
			});
		});
	}

	/**
	 * Finds or starts watching a channel.
	 */
	private static _watch(guildId: Snowflake, channelId: Snowflake, now: number): WatchedChannel {
		let channel = AdaptiveSlowmodeManager._channels.get(channelId);

		if (!channel) {
			channel = {
				guildId,
				counter: new MessageCounter(),
				authors: new RecentAuthors(),
				pace: 0,
				paceSamples: 0,
				sampledAt: now,
				checkedAt: 0,
				busySince: null,
				calmSince: null,
				raised: null,
				changing: false
			};
			AdaptiveSlowmodeManager._channels.set(channelId, channel);
		}

		return channel;
	}

	/**
	 * Finds the group watching a channel.
	 *
	 * @returns The group, or null when no group watches the channel.
	 */
	private static _group(
		config: GuildConfig,
		channelId: Snowflake
	): AdaptiveSlowmodeGroup | null {
		const settings = config.data.adaptive_slowmode;
		if (!settings.groups.length) return null;

		let groups = AdaptiveSlowmodeManager._groups.get(settings);

		if (!groups) {
			groups = new Map(
				settings.groups.flatMap(group => group.channels.map(id => [id, group] as const))
			);
			AdaptiveSlowmodeManager._groups.set(settings, groups);
		}

		return groups.get(channelId) ?? null;
	}

	/**
	 * Checks whether a message counts toward its channel's pace. Bots, webhooks, system messages,
	 * and members slowmode doesn't slow are left out, since slowmode can't help with them.
	 */
	private static _isCounted(message: GuildMessage): boolean {
		if (message.author.bot || message.webhookId) return false;
		if (message.type !== MessageType.Default && message.type !== MessageType.Reply)
			return false;

		const channel = client.state.channels.get(message.channelId);

		return !(
			message.member &&
			channel?.isGuildBased() &&
			channel.permissionsFor(message.member).any(EXEMPT_PERMISSIONS)
		);
	}

	/**
	 * Reads a channel's slowmode from the cache.
	 *
	 * @returns The slowmode in seconds, or null when the channel isn't cached.
	 */
	private static _currentSlowmode(channelId: Snowflake): number | null {
		const channel = client.state.channels.get(channelId);

		return channel ? AdaptiveSlowmodeManager._slowmodeOf(channel) : null;
	}

	/**
	 * Reads a channel's slowmode.
	 *
	 * @returns The slowmode in seconds, or null when the channel has none.
	 */
	private static _slowmodeOf(channel: Channel): number | null {
		return "rateLimitPerUser" in channel ? Number(channel.rateLimitPerUser ?? 0) : null;
	}
}

/**
 * Finds the next slowmode step above the current one.
 *
 * @param current The slowmode now, in seconds.
 * @param maximum The highest slowmode allowed, in seconds.
 * @returns The next step, capped at the maximum.
 */
function stepUp(current: number, maximum: number): number {
	return Math.min(SLOWMODE_STEPS.find(step => step > current) ?? maximum, maximum);
}

/**
 * Finds the next slowmode step below the current one, never below the original.
 *
 * @param current The slowmode now, in seconds.
 * @param original The slowmode before Repaint raised it, in seconds.
 * @returns The next step down.
 */
function stepDown(current: number, original: number): number {
	const step = SLOWMODE_STEPS.findLast(step => step < current) ?? 0;

	return Math.max(step, original);
}

/**
 * Explains lowering a slowmode in the audit log.
 *
 * @param group The group watching the channel, or null when it left adaptive slowmode.
 * @param raised The slowmode Repaint raised.
 * @param target The slowmode being set, in seconds.
 * @param calmPeriod How long the channel had to stay calm, in milliseconds.
 * @returns The reason.
 */
function lowerReason(
	group: AdaptiveSlowmodeGroup | null,
	raised: RaisedSlowmode,
	target: number,
	calmPeriod: number
): string {
	const original = raised.originalSeconds;
	const restored = original
		? `slowmode is back to ${describeSlowmode(original)}, what it was before Repaint raised it.`
		: "slowmode is off again, as it was before Repaint raised it.";

	if (!group)
		return auditReason(
			null,
			`this channel is no longer in an adaptive slowmode group, so ${restored}`
		);

	const calm = `the channel has been calm for ${ms(calmPeriod, { long: true })}`;

	if (target === original) return auditReason(group, `${calm}, so ${restored}`);

	return auditReason(
		group,
		`${calm}, so slowmode was lowered from ${describeSlowmode(raised.currentSeconds)} to ${describeSlowmode(target)}. It keeps stepping down while the channel stays calm, until it's back to ${describeSlowmode(original)}.`
	);
}

/**
 * Explains a slowmode change in the audit log.
 *
 * @param group The group watching the channel, or null when it left adaptive slowmode.
 * @param why What happened, as the rest of the sentence.
 * @returns The reason, within Discord's 512-character limit.
 */
function auditReason(group: AdaptiveSlowmodeGroup | null, why: string): string {
	const source = group ? `Adaptive slowmode, group "${group.name}"` : "Adaptive slowmode";

	return truncate(`${source}: ${why}`, 512);
}

/**
 * Writes a slowmode out.
 *
 * @param seconds The slowmode, in seconds.
 * @returns For example "10 seconds", or "off".
 */
function describeSlowmode(seconds: number): string {
	return seconds ? ms(seconds * 1_000, { long: true }) : "off";
}

/**
 * Describes a channel's slowmode for its notices.
 */
function slowmodeVariables(channelId: Snowflake, seconds: number, originalSeconds: number) {
	const channel = client.state.channels.get(channelId);

	return {
		channel_id: channelId,
		channel_mention: `<#${channelId}>`,
		channel_name: channel && "name" in channel && channel.name ? channel.name : channelId,
		slowmode_seconds: seconds,
		slowmode: describeSlowmode(seconds),
		original_seconds: originalSeconds,
		original_slowmode: describeSlowmode(originalSeconds)
	};
}

/**
 * Describes one change Repaint made to a channel's slowmode.
 */
function changeVariables(
	channelId: Snowflake,
	group: AdaptiveSlowmodeGroup | null,
	seconds: number,
	previousSeconds: number,
	originalSeconds: number
) {
	return {
		...slowmodeVariables(channelId, seconds, originalSeconds),
		group_name: group?.name ?? "Removed",
		slowmode_mode: group?.type ?? "Removed",
		previous_seconds: previousSeconds,
		previous_slowmode: describeSlowmode(previousSeconds)
	};
}
