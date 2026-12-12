import {
	DashboardLiveCounter,
	DashboardLiveCounts,
	DashboardLivePoint,
	LIVE_COUNTERS
} from "@repaint/dashboard-contracts";

/**
 * A counter that remembers recent totals in fixed time buckets, in memory that doesn't grow with
 * how much is counted.
 */
export class BucketedCounter {
	/**
	 * The total of each bucket.
	 */
	private readonly _counts: Float64Array;

	/**
	 * The bucket number each slot holds, or -1 when unused.
	 */
	private readonly _buckets: Float64Array;

	/**
	 * The length of one bucket in milliseconds.
	 */
	private readonly _bucketMs: number;

	/**
	 * @param bucketMs The length of one bucket in milliseconds.
	 * @param bucketCount How many buckets are kept.
	 */
	public constructor(bucketMs: number, bucketCount: number) {
		this._bucketMs = bucketMs;
		this._counts = new Float64Array(bucketCount);
		this._buckets = new Float64Array(bucketCount).fill(-1);
	}

	/**
	 * Adds to the current bucket.
	 *
	 * @param now The current time in milliseconds.
	 * @param amount How much to add.
	 */
	public add(now: number, amount = 1): void {
		const bucket = Math.floor(now / this._bucketMs);
		const slot = bucket % this._buckets.length;

		if (this._buckets[slot] !== bucket) {
			this._buckets[slot] = bucket;
			this._counts[slot] = 0;
		}

		this._counts[slot] = (this._counts[slot] ?? 0) + amount;
	}

	/**
	 * Sums the buckets that overlap a recent window.
	 *
	 * @param now The current time in milliseconds.
	 * @param windowMs The window's length, rounded up to whole buckets.
	 * @returns The total.
	 */
	public sum(now: number, windowMs: number): number {
		const current = Math.floor(now / this._bucketMs);
		const oldest =
			current - Math.min(this._buckets.length, Math.ceil(windowMs / this._bucketMs)) + 1;
		let total = 0;

		this._buckets.forEach((bucket, slot) => {
			if (bucket >= oldest && bucket <= current) total += this._counts[slot] ?? 0;
		});

		return total;
	}
}

/**
 * How long things took over a recent window, keeping a fixed number of samples.
 */
export class LatencyWindow {
	/**
	 * When each sample was taken.
	 */
	private readonly _times: Float64Array;

	/**
	 * How long each sample took.
	 */
	private readonly _values: Float64Array;

	/**
	 * How long a sample counts, in milliseconds.
	 */
	private readonly _windowMs: number;

	/**
	 * The slot the next sample goes in.
	 */
	private _next = 0;

	/**
	 * How many slots hold a sample.
	 */
	private _filled = 0;

	/**
	 * @param windowMs How long a sample counts, in milliseconds.
	 * @param capacity The most samples kept.
	 */
	public constructor(windowMs: number, capacity: number) {
		this._windowMs = windowMs;
		this._times = new Float64Array(capacity);
		this._values = new Float64Array(capacity);
	}

	/**
	 * Records how long one thing took.
	 *
	 * @param now The current time in milliseconds.
	 * @param took How long it took, in milliseconds.
	 */
	public record(now: number, took: number): void {
		this._times[this._next] = now;
		this._values[this._next] = took;
		this._next = (this._next + 1) % this._times.length;
		this._filled = Math.min(this._filled + 1, this._times.length);
	}

	/**
	 * Gets a percentile of the recent samples.
	 *
	 * @param now The current time in milliseconds.
	 * @param percentile From 0 to 100.
	 * @returns The time at the percentile, or null when nothing recent was recorded.
	 */
	public percentile(now: number, percentile: number): number | null {
		const values: number[] = [];

		for (let slot = 0; slot < this._filled; slot++) {
			const time = this._times[slot] ?? 0;
			const value = this._values[slot] ?? 0;

			if (now - time <= this._windowMs) values.push(value);
		}

		if (!values.length) return null;

		values.sort((left, right) => left - right);

		const index = Math.ceil((percentile / 100) * values.length) - 1;

		return values[Math.max(0, Math.min(values.length - 1, index))] ?? null;
	}
}

/**
 * A second, in milliseconds.
 */
const SECOND_MS = 1_000;

/**
 * A minute, in milliseconds.
 */
const MINUTE_MS = 60_000;

/**
 * How long one look at a server's Live page keeps its seconds being written, in milliseconds.
 */
export const WATCH_MS = 15_000;

/**
 * How far back each channel's counts go, in minutes.
 */
const CHANNEL_MINUTES = 15;

/**
 * The most channels counted for one server, so memory stays bounded.
 */
export const MAX_COUNTED_CHANNELS = 500;

/**
 * How long a server with nothing happening is kept in memory, in milliseconds.
 */
const IDLE_MS = CHANNEL_MINUTES * MINUTE_MS;

/**
 * How long scan times count towards percentiles, in milliseconds.
 */
const LATENCY_MS = 5 * MINUTE_MS;

/**
 * The most scan times kept for each server.
 */
const LATENCY_SAMPLES = 256;

/**
 * How long a read or write waits for Redis before it counts as failed, in milliseconds.
 */
const REDIS_TIMEOUT_MS = 2_000;

/**
 * The most minutes kept for another try for each server, the oldest going first.
 */
export const MAX_UNWRITTEN_MINUTES = 60;

/**
 * What of Redis the numbers need: a set of entries for each key, ordered by their time.
 */
export interface LiveRedis {
	/**
	 * Adds an entry at a time, drops what's from that time or before another, and renews how long
	 * the key lasts. Adding the same entry again changes nothing.
	 *
	 * @param key The key.
	 * @param at The entry's time.
	 * @param entry The entry.
	 * @param dropUpTo Entries from this time or before are dropped.
	 * @param ttlSeconds How long the key lasts.
	 * @returns A promise that resolves once it's written.
	 */
	add(
		key: string,
		at: number,
		entry: string,
		dropUpTo: number,
		ttlSeconds: number
	): Promise<void>;

	/**
	 * Reads the entries from after a time, the earliest first.
	 *
	 * @param key The key.
	 * @param at The time.
	 * @returns The entries.
	 */
	after(key: string, at: number): Promise<string[]>;
}

/**
 * How far back a server's plan keeps each series.
 */
export interface LiveLimits {
	/** How many minutes of seconds are kept. */
	readonly secondMinutes: number;

	/** How many hours of minutes are kept. */
	readonly minuteHours: number;
}

/**
 * What the numbers work with.
 */
export interface LiveDependencies {
	/** Where the series are written. */
	readonly redis: LiveRedis;

	/**
	 * Reads the clock.
	 *
	 * @returns The current time in milliseconds.
	 */
	now(): number;

	/**
	 * Reads how far back a server's plan keeps each series.
	 *
	 * @param guildId The server.
	 * @returns The limits.
	 */
	limits(guildId: string): Promise<LiveLimits>;

	/**
	 * Hears of a failed write.
	 *
	 * @param error What went wrong.
	 */
	onError(error: unknown): void;
}

/**
 * One channel's recent counts.
 */
export interface LiveChannelCounts {
	/** The channel. */
	readonly channelId: string;

	/** Members' messages in the last minute. */
	readonly messages1m: number;

	/** Messages scanned in the last 5 minutes. */
	readonly scanned5m: number;
}

/**
 * A count of each thing Live counts, as it's added to.
 */
type Counts = Record<DashboardLiveCounter, number>;

/**
 * A series kept in Redis.
 */
type Series = "seconds" | "minutes";

/**
 * One channel's counters.
 */
interface ChannelCounters {
	/** Members' messages. */
	readonly messages: BucketedCounter;

	/** Scanned messages. */
	readonly scanned: BucketedCounter;

	/** When something was last counted in it. */
	usedAt: number;
}

/**
 * One server's counters.
 */
interface ServerCounters {
	/** The last minute's counts. */
	readonly recent: Record<DashboardLiveCounter, BucketedCounter>;

	/** Each channel's counters. */
	readonly channels: Map<string, ChannelCounters>;

	/** What has been counted since the last tick. */
	second: Counts;

	/** Each minute not yet written, by when it starts. */
	readonly minutes: Map<number, Counts>;

	/** How long recent scans took. */
	readonly scanTimes: LatencyWindow;

	/** Until when someone is looking, so its seconds are written. */
	watchedUntil: number;

	/** When something was last counted. */
	usedAt: number;
}

/**
 * One entry waiting to be written.
 */
interface PendingWrite {
	/** The server. */
	readonly guildId: string;

	/** Which series. */
	readonly series: Series;

	/** The entry. */
	readonly point: DashboardLivePoint;
}

/**
 * Names a server's series in Redis.
 *
 * @param guildId The server.
 * @param series The series.
 * @returns The key.
 */
export function liveKey(guildId: string, series: Series): string {
	return `repaint:live:${guildId}:${series}`;
}

/**
 * The numbers behind the moderation dashboard's Live and Overview pages: counts of what each
 * server's AI Auto Moderation sees, holding no content. Counting only touches memory, so it never
 * holds up what's counted. Once a second what has gathered is written to Redis, which every worker
 * shares and a restart keeps: each minute's totals where something happened, and each second's
 * counts only while someone watches. One round of writes runs at a time. A second it can't take
 * is left out, and a minute is tried again, up to an hour of them for each server. Each server's
 * numbers are its own: nothing here adds servers together.
 */
export class LiveTelemetry {
	/**
	 * When counting started: nothing from before it is in memory.
	 */
	public readonly since: number;

	/**
	 * Each server's counters.
	 */
	private readonly _servers = new Map<string, ServerCounters>();

	/**
	 * What the numbers work with.
	 */
	private readonly _dependencies: LiveDependencies;

	/**
	 * The round of writes under way, if any.
	 */
	private _writing: Promise<void> | null = null;

	/**
	 * @param dependencies What the numbers work with.
	 */
	public constructor(dependencies: LiveDependencies) {
		this._dependencies = dependencies;
		this.since = dependencies.now();
	}

	/**
	 * Counts something that happened in a server.
	 *
	 * @param guildId The server.
	 * @param counter What happened.
	 * @param amount How many times.
	 * @param channelId Where, for what a channel's own counts include.
	 */
	public count(
		guildId: string,
		counter: DashboardLiveCounter,
		amount = 1,
		channelId?: string
	): void {
		if (amount <= 0) return;

		const now = this._dependencies.now();
		const server = this._server(guildId);
		const minute = Math.floor(now / MINUTE_MS) * MINUTE_MS;
		const totals = server.minutes.get(minute) ?? noCounts();

		server.usedAt = now;
		server.second[counter] += amount;
		server.recent[counter].add(now, amount);
		totals[counter] += amount;
		server.minutes.set(minute, totals);

		if (channelId && (counter === "messages" || counter === "scanned"))
			this._channel(server, channelId, now)?.[counter].add(now, amount);
	}

	/**
	 * Records how long one of a server's scans took.
	 *
	 * @param guildId The server.
	 * @param took How long it took, in milliseconds.
	 */
	public scanTook(guildId: string, took: number): void {
		const now = this._dependencies.now();
		const server = this._server(guildId);

		server.usedAt = now;
		server.scanTimes.record(now, took);
	}

	/**
	 * Has a server's seconds written for a while, since someone is looking.
	 *
	 * @param guildId The server.
	 */
	public watch(guildId: string): void {
		this._server(guildId).watchedUntil = this._dependencies.now() + WATCH_MS;
	}

	/**
	 * Gets what was counted in a server's last minute.
	 *
	 * @param guildId The server.
	 * @returns The counts.
	 */
	public lastMinute(guildId: string): DashboardLiveCounts {
		const now = this._dependencies.now();
		const server = this._servers.get(guildId);
		const counts = noCounts();

		if (server)
			for (const name of LIVE_COUNTERS)
				counts[name] = server.recent[name].sum(now, MINUTE_MS);

		return counts;
	}

	/**
	 * Gets each of a server's channels with something counted lately.
	 *
	 * @param guildId The server.
	 * @returns The channels' counts.
	 */
	public channels(guildId: string): LiveChannelCounts[] {
		const now = this._dependencies.now();
		const found: LiveChannelCounts[] = [];

		for (const [channelId, channel] of this._servers.get(guildId)?.channels ?? []) {
			const counts = {
				channelId,
				messages1m: channel.messages.sum(now, MINUTE_MS),
				scanned5m: channel.scanned.sum(now, 5 * MINUTE_MS)
			};

			if (counts.messages1m || counts.scanned5m) found.push(counts);
		}

		return found;
	}

	/**
	 * Gets how long half, and nineteen in twenty, of a server's recent scans took.
	 *
	 * @param guildId The server.
	 * @returns The times in milliseconds, or null where nothing was scanned lately.
	 */
	public scanTimes(guildId: string): { p50: number | null; p95: number | null } {
		const now = this._dependencies.now();
		const times = this._servers.get(guildId)?.scanTimes;

		return {
			p50: times?.percentile(now, 50) ?? null,
			p95: times?.percentile(now, 95) ?? null
		};
	}

	/**
	 * Writes what has gathered since the last tick. Called every second.
	 *
	 * @returns A promise that resolves once this tick's writes end.
	 */
	public tick(): Promise<void> {
		const now = this._dependencies.now();
		const currentMinute = Math.floor(now / MINUTE_MS) * MINUTE_MS;
		const writing = this._writing;
		const writes: PendingWrite[] = [];

		for (const [guildId, server] of this._servers) {
			// While an earlier write is still going, this second is left out of the series.
			if (!writing && server.watchedUntil > now)
				writes.push({
					guildId,
					series: "seconds",
					point: {
						at: Math.floor(now / SECOND_MS) * SECOND_MS,
						counts: server.second
					}
				});

			server.second = noCounts();

			if (!writing)
				for (const [at, counts] of server.minutes)
					if (at < currentMinute)
						writes.push({ guildId, series: "minutes", point: { at, counts } });

			this._forgetIfIdle(guildId, server, now);
		}

		return writing ?? this._write(writes);
	}

	/**
	 * Writes every minute counted so far, the one under way included, as a shutdown does.
	 *
	 * @returns A promise that resolves once they're written or have failed.
	 */
	public async flush(): Promise<void> {
		await this._writing;

		const writes: PendingWrite[] = [];

		for (const [guildId, server] of this._servers)
			for (const [at, counts] of server.minutes)
				writes.push({ guildId, series: "minutes", point: { at, counts } });

		await this._write(writes);
	}

	/**
	 * Reads what a server's series hold since given times, as far back as its plan keeps.
	 *
	 * @param guildId The server.
	 * @param after The newest second and minute already shown.
	 * @returns The later seconds and minutes, the oldest first.
	 * @throws When Redis can't be read, which isn't the same as nothing having happened.
	 */
	public async history(
		guildId: string,
		after: { readonly second: number; readonly minute: number }
	): Promise<{ seconds: DashboardLivePoint[]; minutes: DashboardLivePoint[] }> {
		const now = this._dependencies.now();
		const limits = await this._dependencies.limits(guildId);
		const read = async (series: Series, since: number): Promise<DashboardLivePoint[]> => {
			const from = Math.max(since, now - keptMs(series, limits));
			const entries = await within(
				this._dependencies.redis.after(liveKey(guildId, series), from),
				REDIS_TIMEOUT_MS
			);

			return readPoints(entries, from);
		};
		const [seconds, minutes] = await Promise.all([
			read("seconds", after.second),
			read("minutes", after.minute)
		]);

		return { seconds, minutes };
	}

	/**
	 * Writes a round of entries. A minute is taken out while it's written, and put back where
	 * that fails.
	 *
	 * @param writes The entries.
	 * @returns A promise that resolves once they're written or have failed.
	 */
	private _write(writes: readonly PendingWrite[]): Promise<void> {
		if (!writes.length) return Promise.resolve();

		for (const write of writes)
			if (write.series === "minutes")
				this._servers.get(write.guildId)?.minutes.delete(write.point.at);

		const writing = Promise.allSettled(writes.map(write => this._writeOne(write)))
			.then(results => {
				const failed = results.find(result => result.status === "rejected");

				if (failed) this._dependencies.onError(failed.reason);
			})
			.finally(() => {
				if (this._writing === writing) this._writing = null;
			});

		this._writing = writing;

		return writing;
	}

	/**
	 * Writes one entry, keeping a minute for another try when it fails.
	 *
	 * @param write The entry.
	 * @returns A promise that resolves once it's written.
	 */
	private async _writeOne({ guildId, series, point }: PendingWrite): Promise<void> {
		try {
			const kept = keptMs(series, await this._dependencies.limits(guildId));

			await within(
				this._dependencies.redis.add(
					liveKey(guildId, series),
					point.at,
					JSON.stringify(point),
					this._dependencies.now() - kept,
					Math.ceil(kept / SECOND_MS)
				),
				REDIS_TIMEOUT_MS
			);
		} catch (error) {
			if (series === "minutes") this._keepForAnotherTry(guildId, point);

			throw error;
		}
	}

	/**
	 * Puts back a minute that couldn't be written, dropping the oldest past the limit.
	 *
	 * @param guildId The server.
	 * @param point The minute.
	 */
	private _keepForAnotherTry(guildId: string, { at, counts }: DashboardLivePoint): void {
		const server = this._server(guildId);
		const kept = server.minutes.get(at) ?? noCounts();

		for (const name of LIVE_COUNTERS) kept[name] += counts[name];

		server.minutes.set(at, kept);

		while (server.minutes.size > MAX_UNWRITTEN_MINUTES)
			server.minutes.delete(Math.min(...server.minutes.keys()));
	}

	/**
	 * Gets a server's counters, creating them when it has none.
	 *
	 * @param guildId The server.
	 * @returns The counters.
	 */
	private _server(guildId: string): ServerCounters {
		const existing = this._servers.get(guildId);

		if (existing) return existing;

		const server: ServerCounters = {
			recent: {
				messages: new BucketedCounter(SECOND_MS, 60),
				scanned: new BucketedCounter(SECOND_MS, 60),
				signals: new BucketedCounter(SECOND_MS, 60),
				notChecked: new BucketedCounter(SECOND_MS, 60)
			},
			channels: new Map(),
			second: noCounts(),
			minutes: new Map(),
			scanTimes: new LatencyWindow(LATENCY_MS, LATENCY_SAMPLES),
			watchedUntil: 0,
			usedAt: this._dependencies.now()
		};

		this._servers.set(guildId, server);

		return server;
	}

	/**
	 * Gets a channel's counters, creating them while the server has room.
	 *
	 * @param server The server's counters.
	 * @param channelId The channel.
	 * @param now The current time in milliseconds.
	 * @returns The counters, or null when the server counts too many channels already.
	 */
	private _channel(
		server: ServerCounters,
		channelId: string,
		now: number
	): ChannelCounters | null {
		let channel = server.channels.get(channelId);

		if (!channel) {
			if (server.channels.size >= MAX_COUNTED_CHANNELS) return null;

			channel = {
				messages: new BucketedCounter(MINUTE_MS / 12, CHANNEL_MINUTES * 12),
				scanned: new BucketedCounter(MINUTE_MS / 12, CHANNEL_MINUTES * 12),
				usedAt: now
			};
			server.channels.set(channelId, channel);
		}

		channel.usedAt = now;

		return channel;
	}

	/**
	 * Drops what has had nothing happen for as long as it's counted over.
	 *
	 * @param guildId The server.
	 * @param server Its counters.
	 * @param now The current time in milliseconds.
	 */
	private _forgetIfIdle(guildId: string, server: ServerCounters, now: number): void {
		for (const [channelId, channel] of server.channels)
			if (now - channel.usedAt > IDLE_MS) server.channels.delete(channelId);

		if (!server.minutes.size && server.watchedUntil <= now && now - server.usedAt > IDLE_MS)
			this._servers.delete(guildId);
	}
}

/**
 * Creates a count of nothing.
 *
 * @returns The counts.
 */
function noCounts(): Counts {
	return { messages: 0, scanned: 0, signals: 0, notChecked: 0 };
}

/**
 * Finds how far back a plan keeps a series.
 *
 * @param series The series.
 * @param limits The plan's limits.
 * @returns How far back, in milliseconds.
 */
function keptMs(series: Series, limits: LiveLimits): number {
	return series === "seconds"
		? limits.secondMinutes * MINUTE_MS
		: limits.minuteHours * 60 * MINUTE_MS;
}

/**
 * Rejects where a promise takes longer than there is.
 *
 * @param found The promise.
 * @param ms How long it may take.
 * @returns What it resolves to.
 */
function within<Value>(found: Promise<Value>, ms: number): Promise<Value> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("Redis didn't answer in time.")), ms);

		found.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}

/**
 * Reads a series' entries from after a time, the oldest first. A minute written twice, as around
 * a restart, comes as one. An entry that can't be read is left out.
 *
 * @param entries The entries.
 * @param after The time.
 * @returns The points.
 */
function readPoints(entries: readonly string[], after: number): DashboardLivePoint[] {
	const points = new Map<number, Counts>();

	for (const entry of entries) {
		const read = parsePoint(entry);

		if (!read || read.at <= after) continue;

		const counts = points.get(read.at) ?? noCounts();

		for (const name of LIVE_COUNTERS) counts[name] += read.counts[name];

		points.set(read.at, counts);
	}

	return [...points]
		.sort(([left], [right]) => left - right)
		.map(([at, counts]) => ({ at, counts }));
}

/**
 * Reads one stored entry.
 *
 * @param entry The entry.
 * @returns The point, or null when it can't be read. A count that isn't a number reads as 0.
 */
function parsePoint(entry: string): DashboardLivePoint | null {
	let read: unknown;

	try {
		read = JSON.parse(entry);
	} catch {
		return null;
	}

	if (typeof read !== "object" || read === null || !("at" in read)) return null;
	if (typeof read.at !== "number") return null;

	const stored = "counts" in read && typeof read.counts === "object" ? read.counts : null;
	const counts = noCounts();

	if (stored)
		for (const name of LIVE_COUNTERS) {
			const value: unknown = Reflect.get(stored, name);

			if (typeof value === "number") counts[name] = value;
		}

	return { at: read.at, counts };
}
