import {
	DashboardPerson,
	DashboardCaseStatus,
	DashboardLiveChannel,
	DashboardLiveSignal,
	LIVE_FEED_PAGE_SIZE,
	DashboardChannelName,
	DashboardPluginHealth,
	rpcRequestLive,
	rpcRequestOverview
} from "@repaint/dashboard-contracts";
import { DB, SignalSource } from "@repaint/database";
import { Kysely, sql } from "kysely";
import { activePluginApps, describePeak } from "@repaint/config";
import { RequestOutput, ResponseInput } from "@repaint/rpc";
import { captureError } from "@lib/Utils.js";
import { gatewayRedis, database } from "@root/Runtime.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { LiveTelemetry, LiveChannelCounts } from "@lib/live/Telemetry.js";
import { CaseLookups } from "@lib/detection/CaseBrowser.js";
import { listAutomaticEntries } from "@lib/AuditLog.js";
import { describeAuditEntry } from "@lib/AuditViews.js";
import { DashboardContext } from "@lib/Dashboard.js";
import { appName, pluginHealth } from "@lib/plugins/Store.js";
import {
	createLookups,
	describeEntry,
	describeQueueFill
} from "@lib/detection/managers/Dashboard.js";
import { ContentAnalysisManager } from "@lib/detection/managers/ContentAnalysisManager.js";
import { DetectionManager } from "@lib/detection/managers/DetectionManager.js";
import { PeakManager } from "@lib/detection/managers/RiskManager.js";
import { PluginManager } from "@lib/plugins/Plugins.js";

/**
 * How often what has gathered is written, in milliseconds.
 */
const TICK_MS = 1_000;

/**
 * How often the same failure is reported, in milliseconds, since writes run every second and
 * Live is read every few.
 */
const REPORT_EVERY_MS = 10 * 60_000;

/**
 * The bot's one set of Live numbers, kept in the Redis the gateway already uses. A server with AI
 * Auto Moderation off is counted nowhere: callers count only where it's on.
 */
export class Live {
	/**
	 * The numbers.
	 */
	private static readonly _telemetry = new LiveTelemetry({
		redis: {
			add: async (key, at, entry, dropUpTo, ttlSeconds) => {
				const results = await gatewayRedis
					.multi()
					.zadd(key, at, entry)
					.zremrangebyscore(key, "-inf", dropUpTo)
					.expire(key, ttlSeconds)
					.exec();
				const failed = results?.find(([error]) => error);

				if (!results) throw new Error("Redis refused the write.");
				if (failed) throw failed[0];
			},
			// The bracket leaves out the time itself.
			after: (key, at) => gatewayRedis.zrangebyscore(key, `(${at}`, "+inf")
		},
		now: () => Date.now(),
		limits: async guildId => {
			const config = await ConfigManager.getGuildConfig(guildId);

			return {
				secondMinutes: config.limit("live_second_minutes"),
				minuteHours: config.limit("live_minute_hours")
			};
		},
		onError: error => Live.reportError(error, "Could not write the Live page's numbers.")
	});

	/**
	 * When each kind of failure was last reported.
	 */
	private static readonly _reportedAt = new Map<string, number>();

	/**
	 * The timer that writes the numbers, once they're first used.
	 */
	private static _timer: ReturnType<typeof setInterval> | null = null;

	/**
	 * Whether the bot is shutting down.
	 */
	private static _isStopped = false;

	/**
	 * Gets the numbers, writing them each second from the first time they're used.
	 *
	 * @returns The numbers.
	 */
	public static get telemetry(): LiveTelemetry {
		if (!Live._timer && !Live._isStopped) {
			Live._timer = setInterval(() => void Live._telemetry.tick(), TICK_MS);
			Live._timer.unref();
		}

		return Live._telemetry;
	}

	/**
	 * Reports a failure with the Live numbers, unless the same one was reported lately.
	 *
	 * @param error What went wrong.
	 * @param message What was being done.
	 */
	public static reportError(error: unknown, message: string): void {
		const now = Date.now();

		if (now - (Live._reportedAt.get(message) ?? 0) < REPORT_EVERY_MS) return;

		Live._reportedAt.set(message, now);
		captureError(error, message, { component: "live" });
	}

	/**
	 * Writes what has been counted so far, and nothing from then on, as a shutdown does.
	 *
	 * @returns A promise that resolves once it's written or has failed.
	 */
	public static async stop(): Promise<void> {
		if (Live._timer) clearInterval(Live._timer);

		Live._isStopped = true;
		Live._timer = null;
		await Live._telemetry.flush();
	}
}

/**
 * How long a name is held, in milliseconds.
 */
export const NAME_HELD_MS = 60_000;

/**
 * The most names held at once.
 */
export const MAX_HELD_NAMES = 5_000;

/**
 * Names members for the pages the dashboard asks for every few seconds. Discord keeps no record of
 * someone who left, so naming them takes asking it each time, and a moderator's feed is often full
 * of people who were just removed. A name is held briefly, apart for each server, and only in
 * memory.
 */
export class RecentNames {
	/**
	 * Each held name, by server and member, the oldest first.
	 */
	private readonly _held = new Map<
		string,
		{ until: number; person: Promise<DashboardPerson> }
	>();

	/**
	 * Reads the clock.
	 */
	private readonly _now: () => number;

	/**
	 * @param now Reads the clock.
	 */
	public constructor(now: () => number = Date.now) {
		this._now = now;
	}

	/**
	 * Gets a member's names as last read in a server, reading them where they aren't held.
	 *
	 * @param guildId The server.
	 * @param userId The member.
	 * @param read Reads them.
	 * @returns Their names.
	 */
	public read(
		guildId: string,
		userId: string,
		read: () => Promise<DashboardPerson>
	): Promise<DashboardPerson> {
		const key = `${guildId}:${userId}`;
		const now = this._now();
		const held = this._held.get(key);

		if (held && held.until > now) return held.person;

		const person = read();

		this._held.delete(key);
		this._held.set(key, { until: now + NAME_HELD_MS, person });

		const oldest = this._held.keys().next();

		if (this._held.size > MAX_HELD_NAMES && !oldest.done) this._held.delete(oldest.value);

		person.catch(() => {
			if (this._held.get(key)?.person === person) this._held.delete(key);
		});

		return person;
	}
}

/**
 * The most channels the board lists.
 */
export const MAX_BOARD_CHANNELS = 25;

/**
 * A minute, in milliseconds.
 */
const MINUTE_MS = 60_000;

/**
 * A signal as the feed reads it. Only columns that can't hold content are read: a signal's text
 * and evidence stay with its case, behind the age confirmation.
 */
export interface FeedRow {
	/** The signal's ID. */
	readonly id: number;

	/** Where it came from. */
	readonly source: SignalSource;

	/** The plugin app that sent it, for a plugin's signal. */
	readonly plugin_app_id: string | null;

	/** Its kind. */
	readonly kind: string;

	/** How sure its producer was. */
	readonly confidence: number;

	/** Whether a fallback model produced it. */
	readonly fallback: boolean;

	/** The member it's about. */
	readonly member_id: string | null;

	/** The channel it's about. */
	readonly channel_id: string | null;

	/** When it was observed. */
	readonly created_at: Date;

	/** The case it counts towards: an open one where there is one. */
	readonly case: { readonly id: number; readonly status: DashboardCaseStatus } | null;
}

/**
 * What narrows the feed.
 */
export interface FeedQuery {
	/** Only signals from one source. */
	readonly source?: SignalSource;

	/** Only signals about one channel. */
	readonly channelId?: string;

	/** The page, from 1. */
	readonly page: number;
}

/**
 * When the board marks a channel as hot.
 */
export interface HotThresholds {
	/** Signals in 5 minutes that make a channel hot. */
	readonly hot_signals_5m: number;

	/** Signals in 15 minutes that make a channel hot. */
	readonly hot_signals_15m: number;
}

/**
 * A channel's row on the board, before it's named.
 */
export type BoardRow = Omit<DashboardLiveChannel, "channel" | "sampledPercent"> & {
	readonly channelId: string;
};

/**
 * A channel's recent signals.
 */
interface ChannelSignals {
	/** Signals in the last 5 minutes. */
	readonly signals5m: number;

	/** Signals in the last 15 minutes. */
	readonly signals15m: number;
}

/**
 * Reads a page of a server's newest signals.
 *
 * @param database The database.
 * @param guildId The server.
 * @param query What narrows it, and which page.
 * @param reach How many of the newest signals the server's plan lets the feed go back through. A
 * filter looks within those, so no read takes in more however few match.
 * @returns The page, how many signals the feed can show, and the page, which is the last one when
 * the one asked for is past it.
 */
export async function readLiveFeed(
	database: Kysely<DB>,
	guildId: string,
	query: FeedQuery,
	reach: number
): Promise<{ rows: FeedRow[]; total: number; page: number }> {
	const newest = database
		.selectFrom("DetectionSignal")
		.select([
			"id",
			"source",
			"plugin_app_id",
			"kind",
			"confidence",
			"fallback",
			"member_id",
			"channel_id",
			"created_at"
		])
		.where("guild_id", "=", guildId)
		.orderBy("created_at", "desc")
		.orderBy("id", "desc")
		.limit(reach);
	let matching = database.selectFrom(newest.as("reached"));

	if (query.source) matching = matching.where("reached.source", "=", query.source);
	if (query.channelId) matching = matching.where("reached.channel_id", "=", query.channelId);

	const counted = await matching
		.select(eb => eb.fn.countAll<string>().as("count"))
		.executeTakeFirstOrThrow();
	const total = Number(counted.count);
	const page = Math.min(query.page, Math.max(1, Math.ceil(total / LIVE_FEED_PAGE_SIZE)));
	const rows = await matching
		.selectAll()
		.orderBy("reached.created_at", "desc")
		.orderBy("reached.id", "desc")
		.limit(LIVE_FEED_PAGE_SIZE)
		.offset((page - 1) * LIVE_FEED_PAGE_SIZE)
		.execute();
	const cases = await readSignalCases(
		database,
		guildId,
		rows.map(row => row.id)
	);

	return {
		rows: rows.map(row => ({ ...row, case: cases.get(row.id) ?? null })),
		total,
		page
	};
}

/**
 * Finds the case each signal counts towards: an open one first, then the newest.
 *
 * @param database The database.
 * @param guildId The server.
 * @param signalIds The signals.
 * @returns Each signal's case, by its ID. A signal without one is left out.
 */
export async function readSignalCases(
	database: Kysely<DB>,
	guildId: string,
	signalIds: readonly number[]
): Promise<Map<number, NonNullable<FeedRow["case"]>>> {
	const found = new Map<number, NonNullable<FeedRow["case"]>>();

	if (!signalIds.length) return found;

	const links = await database
		.selectFrom("DetectionCaseSignal as link")
		.innerJoin("DetectionCase as case", join =>
			join
				.onRef("case.guild_id", "=", "link.guild_id")
				.onRef("case.id", "=", "link.case_id")
		)
		.select(["link.signal_id", "case.id", "case.status"])
		.where("link.guild_id", "=", guildId)
		.where("link.signal_id", "in", signalIds)
		.orderBy(sql`("case"."status" = 'Open')`, "asc")
		.orderBy("case.opened_at", "asc")
		.execute();

	// Each later one replaces what came before, so the one kept is the last in this order.
	for (const link of links) found.set(link.signal_id, { id: link.id, status: link.status });

	return found;
}

/**
 * Describes one signal of the feed.
 *
 * @param lookups Names, as the viewer may be told them.
 * @param row The signal.
 * @returns The signal as the dashboard shows it.
 */
export async function describeLiveSignal(
	lookups: CaseLookups,
	row: FeedRow
): Promise<DashboardLiveSignal> {
	const [label, member, channel] = await Promise.all([
		lookups.kindLabel(row.kind),
		row.member_id ? lookups.person(row.member_id) : null,
		row.channel_id ? lookups.channel(row.channel_id) : null
	]);

	return {
		id: row.id,
		at: row.created_at.getTime(),
		label,
		mark: { source: row.source, app: row.plugin_app_id },
		confidence: row.confidence,
		isFallback: row.fallback,
		member,
		channel,
		case: row.case
	};
}

/**
 * Counts each channel's signals in the last 5 and 15 minutes.
 *
 * @param database The database.
 * @param guildId The server.
 * @param now The current time.
 * @returns Each channel's counts, by its ID.
 */
export async function readChannelSignals(
	database: Kysely<DB>,
	guildId: string,
	now: Date
): Promise<Map<string, ChannelSignals>> {
	const since = (minutes: number) => new Date(now.getTime() - minutes * MINUTE_MS);
	const rows = await database
		.selectFrom("DetectionSignal")
		.select(eb => [
			"channel_id",
			eb.fn.countAll<string>().filterWhere("created_at", ">", since(5)).as("recent"),
			eb.fn.countAll<string>().as("count")
		])
		.where("guild_id", "=", guildId)
		.where("channel_id", "is not", null)
		.where("created_at", ">", since(15))
		.groupBy("channel_id")
		.execute();

	return new Map(
		rows.flatMap(row =>
			row.channel_id
				? [
						[
							row.channel_id,
							{ signals5m: Number(row.recent), signals15m: Number(row.count) }
						]
					]
				: []
		)
	);
}

/**
 * Ranks the channels with anything happening: hot ones first, then by their signals lately and
 * how busy they are now.
 *
 * @param counted Each channel's recent counts.
 * @param signals Each channel's recent signals.
 * @param thresholds When a channel is hot.
 * @returns The busiest channels.
 */
export function rankChannels(
	counted: readonly LiveChannelCounts[],
	signals: ReadonlyMap<string, ChannelSignals>,
	thresholds: HotThresholds
): BoardRow[] {
	const byChannel = new Map(counted.map(counts => [counts.channelId, counts]));
	const ids = new Set([...byChannel.keys(), ...signals.keys()]);
	const rows = [...ids].map((channelId): BoardRow => {
		const found = signals.get(channelId) ?? { signals5m: 0, signals15m: 0 };

		return {
			channelId,
			messages1m: byChannel.get(channelId)?.messages1m ?? 0,
			scanned5m: byChannel.get(channelId)?.scanned5m ?? 0,
			...found,
			isHot:
				found.signals5m >= thresholds.hot_signals_5m ||
				found.signals15m >= thresholds.hot_signals_15m
		};
	});

	return rows
		.sort(
			(left, right) =>
				Number(right.isHot) - Number(left.isHot) ||
				heat(right) - heat(left) ||
				right.signals15m - left.signals15m ||
				left.channelId.localeCompare(right.channelId)
		)
		.slice(0, MAX_BOARD_CHANNELS);
}

/**
 * Weighs how busy a channel is. Signals count for far more than traffic.
 *
 * @param row The channel.
 * @returns Its weight.
 */
function heat(row: BoardRow): number {
	return row.signals5m * 10 + row.messages1m;
}

/**
 * How much of what waits the Overview lists.
 */
const OVERVIEW_WAITING = 5;

/**
 * How many of Repaint's own actions the Overview lists.
 */
const OVERVIEW_ACTIONS = 10;

/**
 * A day, in milliseconds.
 */
const DAY_MS = 86_400_000;

/**
 * Both pages are asked for every few seconds, so who they name is held for a while.
 */
const NAMES = new RecentNames();

/**
 * Reads what the Live page shows, and has the server's seconds written while it's looked at.
 *
 * @param context The authorized guild, viewer, and configuration.
 * @param request What of the page is asked for.
 * @returns The page, with no content.
 */
export async function getLive(
	context: DashboardContext,
	{ query }: RequestOutput<typeof rpcRequestLive>
): Promise<ResponseInput<typeof rpcRequestLive>> {
	const { guild, config } = context;
	const { detection } = config.data;
	const numbers = Live.telemetry;
	const reach = config.limit("live_events");

	if (detection.enabled) numbers.watch(guild.id);

	const [history, feed, signals, pipeline, lookups] = await Promise.all([
		numbers.history(guild.id, query.after).catch((error: unknown) => {
			Live.reportError(error, "Could not read the Live page's numbers.");

			return null;
		}),
		readLiveFeed(database, guild.id, query, reach),
		readChannelSignals(database, guild.id, new Date()),
		ContentAnalysisManager.status(config),
		createPolledLookups(context)
	]);
	const board = rankChannels(numbers.channels(guild.id), signals, detection.live);
	const shares = new Map(
		ContentAnalysisManager.shares(config).map(share => [
			share.channelId,
			Math.round((share.scans / share.messages) * 100)
		])
	);

	return {
		isOn: detection.enabled,
		countingSince: numbers.since,
		lastMinute: detection.enabled ? numbers.lastMinute(guild.id) : null,
		history,
		kept: {
			secondMinutes: config.limit("live_second_minutes"),
			minuteHours: config.limit("live_minute_hours")
		},
		channels: await Promise.all(
			board.map(async ({ channelId, ...counts }) => ({
				...counts,
				sampledPercent: shares.get(channelId) ?? null,
				channel: await lookups.channel(channelId)
			}))
		),
		pipeline,
		peaks: await Promise.all(
			PeakManager.active(guild.id).map(async peak => ({
				// A channel is named only to those who can see it.
				words: describePeak(
					peak,
					peak.channelId ? channelWords(await lookups.channel(peak.channelId)) : null
				),
				startedAt: peak.startedAt
			}))
		),
		feed: {
			signals: await Promise.all(feed.rows.map(row => describeLiveSignal(lookups, row))),
			page: feed.page,
			pageSize: LIVE_FEED_PAGE_SIZE,
			total: feed.total,
			reach
		}
	};
}

/**
 * Reads what the Overview shows: what waits, how scanning stands, and what Repaint did itself.
 *
 * @param context The authorized guild, viewer, and configuration.
 * @returns The page, with no content.
 */
export async function getOverview(
	context: DashboardContext
): Promise<ResponseInput<typeof rpcRequestOverview>> {
	const { guild, config } = context;
	const numbers = Live.telemetry;
	const keptSince = new Date(Date.now() - config.limit("audit_log_retention_days") * DAY_MS);
	const [browsed, automatic, pipeline, lookups, plugins] = await Promise.all([
		DetectionManager.browseCases(config, { view: "queue", sort: "score", page: 1 }),
		listAutomaticEntries(database, guild.id, keptSince, OVERVIEW_ACTIONS),
		ContentAnalysisManager.status(config),
		createPolledLookups(context),
		readPluginHealth(context)
	]);
	const [waiting, actions] = await Promise.all([
		Promise.all(
			browsed.page.entries
				.slice(0, OVERVIEW_WAITING)
				.map(entry => describeEntry(lookups, entry))
		),
		Promise.all(automatic.map(row => describeAuditEntry(lookups, row)))
	]);

	return {
		isOn: config.data.detection.enabled,
		countingSince: numbers.since,
		lastMinute: config.data.detection.enabled ? numbers.lastMinute(guild.id) : null,
		pipeline,
		queue: describeQueueFill(config, browsed.queue, browsed.waiting),
		waiting,
		waitingTotal: browsed.page.total,
		automatic: actions.filter(entry => entry !== null),
		plugins
	};
}

/**
 * Says how each plugin app with a kind turned on is doing.
 *
 * @param context The authorized guild and configuration.
 * @returns Each app's health, or none while AI Auto Moderation is off.
 */
async function readPluginHealth({
	guild,
	config
}: DashboardContext): Promise<DashboardPluginHealth[]> {
	const { plugins } = config.data.detection;
	const apps = activePluginApps(config.data.detection, config.limit("plugin_apps")).filter(
		app => app.kinds.length
	);

	if (!config.data.detection.enabled || !apps.length) return [];

	const [states, webhooks] = await Promise.all([
		PluginManager.store.states(guild.id),
		PluginManager.store.webhooks(guild.id)
	]);

	return pluginHealth(
		apps.map(app => ({
			id: app.id,
			name: appName(app.id, plugins.apps, ConfigManager.global.plugins.apps)
		})),
		states,
		plugins.quiet_after_minutes,
		Date.now(),
		webhooks
	);
}

/**
 * Names a channel in a peak's words, as this viewer may see it.
 *
 * @param channel The channel.
 * @returns Its name, or null when the viewer can't see it.
 */
function channelWords(channel: DashboardChannelName): string | null {
	return channel.name === null ? null : `#${channel.name}`;
}

/**
 * Names what a reply mentions, as this viewer may be told it, holding members' names a while.
 *
 * @param context The authorized guild and viewer.
 * @returns The lookups.
 */
async function createPolledLookups(context: DashboardContext): Promise<CaseLookups> {
	const lookups = await createLookups(context);

	return {
		...lookups,
		person: userId => NAMES.read(context.guild.id, userId, () => lookups.person(userId))
	};
}
