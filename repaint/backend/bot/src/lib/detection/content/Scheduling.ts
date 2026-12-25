import { GapInput } from "@repaint/config";
import { DetectionGapReason } from "@repaint/database";
import { ModerationOutcome } from "@lib/detection/Types.js";
import {
	ACCOUNT_TEXT_INPUT,
	ScanJob,
	ScanResult,
	ScanServer
} from "@lib/detection/content/Scanner.js";
import { messageGap } from "@lib/detection/content/Signals.js";
import { SkippedMessage } from "@lib/detection/Skips.js";

/**
 * The highest OpenAI score that still lets text skip Jev while the gate is on, by sensitivity.
 */
const ESCALATION_SCORES: Readonly<Record<GateSensitivity, number>> = {
	lenient: 0.5,
	medium: 0.3,
	strict: 0.15
};

/**
 * How many requests with images Jev must reject in a row before images are turned off.
 */
const REJECTIONS_TO_BREAK = 5;

/**
 * How long images stay off after Jev keeps rejecting requests that have some, in milliseconds.
 */
const IMAGE_BREAK_MS = 15 * 60_000;

/**
 * Why a risk queue discarded an entry.
 */
export type DiscardReason = "expired" | "overflow";

/**
 * An item waiting in a risk queue.
 */
export interface QueueEntry {
	/** How urgently the item should be scanned, from 0 to 1. */
	readonly risk: number;

	/** When the item entered the queue, in milliseconds since the epoch. */
	readonly enqueuedAt: number;
}

/**
 * Why the gate is on.
 */
export type GateReason = "rate_limited" | "queue_depth" | "queue_wait";

/**
 * The conditions that put a server under pressure.
 */
export interface GatePressure {
	/** How many scans wait in the server's queue. */
	readonly queueDepth: number;

	/** How long the oldest queued scan has waited, in milliseconds. */
	readonly oldestWait: number;

	/** Whether Jev is rate limiting requests. */
	readonly rateLimited: boolean;
}

/**
 * The thresholds that switch a server's gate on and off.
 */
export interface GateThresholds {
	/** The queue depth that switches the gate on. */
	readonly depth: number;

	/** The oldest wait, in milliseconds, that switches the gate on. */
	readonly wait: number;

	/** How long the gate stays on after pressure ends, in milliseconds. */
	readonly cooldown: number;
}

/**
 * How readily the gate forwards text to Jev while a server sheds load.
 */
export type GateSensitivity = "lenient" | "medium" | "strict";

/**
 * A bounded priority queue that returns the riskiest, then oldest, entry first. Entries older than
 * the queue's maximum wait are discarded rather than scanned, because a late scan rarely helps
 * moderators. When the queue is full, the least risky entry is dropped. Every discard is reported,
 * so the caller can record that the message wasn't checked.
 */
export class RiskQueue<Entry extends QueueEntry> {
	/**
	 * The binary max-heap holding the entries.
	 */
	private readonly _heap: Entry[] = [];

	/**
	 * The most entries kept.
	 */
	private readonly _capacity: number;

	/**
	 * Called for every entry discarded without being returned.
	 */
	private readonly _onDiscard: (entry: Entry, reason: DiscardReason) => void;

	/**
	 * @param capacity The most entries kept.
	 * @param onDiscard Called for every entry discarded without being returned.
	 */
	public constructor(
		capacity: number,
		onDiscard: (entry: Entry, reason: DiscardReason) => void
	) {
		this._capacity = capacity;
		this._onDiscard = onDiscard;
	}

	/**
	 * How many entries are queued.
	 */
	public get size(): number {
		return this._heap.length;
	}

	/**
	 * Adds an entry, dropping the least risky entry when the queue is full. The dropped entry may
	 * be the one being added.
	 *
	 * @param entry The entry.
	 */
	public push(entry: Entry): void {
		if (this._heap.length < this._capacity) {
			this._insert(entry);
			return;
		}

		const lowestIndex = this._lowestIndex();
		const lowest = this._heap[lowestIndex];

		if (!lowest || compareEntries(entry, lowest) <= 0) {
			this._onDiscard(entry, "overflow");
			return;
		}

		this._removeAt(lowestIndex);
		this._insert(entry);
		this._onDiscard(lowest, "overflow");
	}

	/**
	 * Removes and returns the riskiest entry that hasn't expired.
	 *
	 * @param now The current time in milliseconds.
	 * @param maxWait How long an entry may wait before it expires.
	 * @returns The next entry, or null when none remain.
	 */
	public pop(now: number, maxWait: number): Entry | null {
		this.prune(now, maxWait);

		const top = this._heap[0];

		if (!top) return null;

		this._removeAt(0);

		return top;
	}

	/**
	 * Gets the riskiest entry that hasn't expired, leaving it queued.
	 *
	 * @param now The current time in milliseconds.
	 * @param maxWait How long an entry may wait before it expires.
	 * @returns The next entry, or null when none remain.
	 */
	public peek(now: number, maxWait: number): Entry | null {
		this.prune(now, maxWait);

		return this._heap[0] ?? null;
	}

	/**
	 * Gets when the longest-waiting entry was queued.
	 *
	 * @returns The oldest enqueue time, or null when the queue is empty.
	 */
	public oldestEnqueuedAt(): number | null {
		return this._heap.reduce<number | null>(
			(oldest, entry) =>
				oldest === null || entry.enqueuedAt < oldest ? entry.enqueuedAt : oldest,
			null
		);
	}

	/**
	 * Removes every entry that waited longer than allowed.
	 *
	 * @param now The current time in milliseconds.
	 * @param maxWait How long an entry may wait before it expires.
	 */
	public prune(now: number, maxWait: number): void {
		const kept: Entry[] = [];
		const expired: Entry[] = [];

		for (const entry of this._heap)
			(now - entry.enqueuedAt <= maxWait ? kept : expired).push(entry);

		if (!expired.length) return;

		this._heap.length = 0;

		for (const entry of kept) this._insert(entry);
		for (const entry of expired) this._onDiscard(entry, "expired");
	}

	/**
	 * Finds the position of the least urgent entry.
	 *
	 * @returns Its position.
	 */
	private _lowestIndex(): number {
		let lowest = 0;

		for (let index = 1; index < this._heap.length; index++)
			if (compareEntries(this._entry(index), this._entry(lowest)) < 0) lowest = index;

		return lowest;
	}

	/**
	 * Inserts an entry and restores heap order.
	 *
	 * @param entry The entry.
	 */
	private _insert(entry: Entry): void {
		this._heap.push(entry);
		this._siftUp(this._heap.length - 1);
	}

	/**
	 * Removes the entry at a position and restores heap order.
	 *
	 * @param index The position.
	 */
	private _removeAt(index: number): void {
		const last = this._heap.pop();

		if (!last || index === this._heap.length) return;

		this._heap[index] = last;
		this._siftDown(index);
		this._siftUp(index);
	}

	/**
	 * Moves an entry toward the root while it's more urgent than its parent.
	 *
	 * @param index The entry's position.
	 */
	private _siftUp(index: number): void {
		let current = index;

		while (current > 0) {
			const parent = (current - 1) >> 1;

			if (compareEntries(this._entry(current), this._entry(parent)) <= 0) return;

			this._swap(current, parent);
			current = parent;
		}
	}

	/**
	 * Moves an entry toward the leaves while a child is more urgent.
	 *
	 * @param index The entry's position.
	 */
	private _siftDown(index: number): void {
		let current = index;

		while (true) {
			let largest = current;

			for (const child of [current * 2 + 1, current * 2 + 2])
				if (
					child < this._heap.length &&
					compareEntries(this._entry(child), this._entry(largest)) > 0
				)
					largest = child;

			if (largest === current) return;

			this._swap(current, largest);
			current = largest;
		}
	}

	/**
	 * Swaps two heap positions.
	 *
	 * @param left One position.
	 * @param right The other.
	 */
	private _swap(left: number, right: number): void {
		const value = this._entry(left);

		this._heap[left] = this._entry(right);
		this._heap[right] = value;
	}

	/**
	 * Reads the entry at a position the heap is known to hold.
	 *
	 * @param index The position.
	 * @returns The entry.
	 * @throws Error When the position is outside the heap.
	 */
	private _entry(index: number): Entry {
		const entry = this._heap[index];

		if (!entry) throw new Error(`The risk queue has no entry at ${index}.`);

		return entry;
	}
}

/**
 * A rate limiter that refills continuously up to a per-minute capacity.
 */
export class TokenBucket {
	/**
	 * The tokens added per minute, which is also the capacity.
	 */
	private _perMinute: number;

	/**
	 * The tokens available.
	 */
	private _tokens: number;

	/**
	 * When the bucket was last refilled, in milliseconds since the epoch.
	 */
	private _refilledAt: number;

	/**
	 * Creates a full bucket.
	 *
	 * @param perMinute The tokens added per minute, which is also the capacity.
	 * @param now The current time in milliseconds.
	 */
	public constructor(perMinute: number, now: number) {
		this._perMinute = perMinute;
		this._tokens = perMinute;
		this._refilledAt = now;
	}

	/**
	 * Changes the refill rate and capacity, keeping the current tokens within the new capacity.
	 *
	 * @param perMinute The tokens added per minute.
	 * @param now The current time in milliseconds.
	 */
	public setRate(perMinute: number, now: number): void {
		this._refill(now);
		this._perMinute = perMinute;
		this._tokens = Math.min(this._tokens, perMinute);
	}

	/**
	 * Takes one token if one is available.
	 *
	 * @param now The current time in milliseconds.
	 * @returns Whether a token was taken.
	 */
	public take(now: number): boolean {
		this._refill(now);

		if (this._tokens < 1) return false;

		this._tokens -= 1;

		return true;
	}

	/**
	 * Gets how long until the next whole token is available.
	 *
	 * @param now The current time in milliseconds.
	 * @returns The delay in milliseconds, or zero when a token is available.
	 */
	public msUntilToken(now: number): number {
		this._refill(now);

		if (this._tokens >= 1) return 0;

		return Math.ceil(((1 - this._tokens) * 60_000) / this._perMinute);
	}

	/**
	 * Gives back a token taken for a request that wasn't made.
	 */
	public refund(): void {
		this._tokens = Math.min(this._perMinute, this._tokens + 1);
	}

	/**
	 * Adds the tokens earned since the last refill.
	 *
	 * @param now The current time in milliseconds.
	 */
	private _refill(now: number): void {
		const elapsed = Math.max(0, now - this._refilledAt);

		this._tokens = Math.min(
			this._perMinute,
			this._tokens + (elapsed * this._perMinute) / 60_000
		);
		this._refilledAt = now;
	}
}

/**
 * Decides when a server sheds load by requiring an OpenAI escalation before scanning text with
 * Jev. It turns on as soon as any pressure appears, and off only after no pressure has been seen
 * for the cooldown, so it doesn't flap during a long burst.
 */
export class AdaptiveGate {
	/**
	 * Why the gate is on, or null when it's off.
	 */
	private _reason: GateReason | null = null;

	/**
	 * When pressure was last seen, in milliseconds since the epoch.
	 */
	private _pressuredAt = 0;

	/**
	 * Why the gate is on, or null when it's off.
	 */
	public get reason(): GateReason | null {
		return this._reason;
	}

	/**
	 * Updates the gate from current pressure.
	 *
	 * @param pressure The current pressure on the server.
	 * @param thresholds The thresholds that control the gate.
	 * @param now The current time in milliseconds.
	 * @returns Whether the gate changed between on and off.
	 */
	public update(pressure: GatePressure, thresholds: GateThresholds, now: number): boolean {
		const wasOn = this._reason !== null;
		const reason = pressureReason(pressure, thresholds);

		if (reason) {
			this._reason = reason;
			this._pressuredAt = now;
		} else if (this._reason && now - this._pressuredAt >= thresholds.cooldown) {
			this._reason = null;
		}

		return wasOn !== (this._reason !== null);
	}
}

/**
 * Stops images going to Jev for a while after it rejects several requests with images in a row.
 * One rejection can be about that image alone, so it doesn't stop every other server's.
 */
export class ImageBreaker {
	/**
	 * How long images stay off once stopped, in milliseconds.
	 */
	private readonly _duration: number;

	/**
	 * When images may be sent again, in milliseconds since the epoch.
	 */
	private _openUntil = 0;

	/**
	 * How many requests with images were rejected since one was last answered.
	 */
	private _rejections = 0;

	/**
	 * @param duration How long images stay off once stopped, in milliseconds.
	 */
	public constructor(duration = IMAGE_BREAK_MS) {
		this._duration = duration;
	}

	/**
	 * Counts a rejected request that had images, and turns images off when it's one too many.
	 *
	 * @param now The current time in milliseconds.
	 * @returns Whether images were turned off.
	 */
	public rejected(now: number): boolean {
		this._rejections += 1;

		if (this._rejections < REJECTIONS_TO_BREAK) return false;

		this._rejections = 0;
		this._openUntil = now + this._duration;

		return true;
	}

	/**
	 * Notes that Jev answered a request that had images.
	 */
	public answered(): void {
		this._rejections = 0;
	}

	/**
	 * Checks whether images may be sent.
	 *
	 * @param now The current time in milliseconds.
	 * @returns Whether they may.
	 */
	public allowsImages(now: number): boolean {
		return now >= this._openUntil;
	}
}

/**
 * Checks whether text should still go to Jev while the gate is on.
 *
 * @param outcome What OpenAI said about the text.
 * @param sensitivity How readily to forward.
 * @returns Whether any category reached the sensitivity's score, or OpenAI couldn't answer.
 */
export function shouldEscalate(outcome: ModerationOutcome, sensitivity: GateSensitivity): boolean {
	// Without an answer, nothing says the text is safe to skip.
	if (!outcome.ok) return true;

	return Object.values(outcome.scores).some(score => score >= ESCALATION_SCORES[sensitivity]);
}

/**
 * Orders entries by urgency.
 *
 * @param left One entry.
 * @param right The other.
 * @returns A positive number when `left` is more urgent.
 */
function compareEntries(left: QueueEntry, right: QueueEntry): number {
	if (left.risk !== right.risk) return left.risk - right.risk;

	return right.enqueuedAt - left.enqueuedAt;
}

/**
 * Finds the pressure that should switch a gate on.
 *
 * @param pressure The current pressure.
 * @param thresholds The gate's thresholds.
 * @returns Why the gate should be on, or null when it shouldn't.
 */
function pressureReason(pressure: GatePressure, thresholds: GateThresholds): GateReason | null {
	if (pressure.rateLimited) return "rate_limited";
	if (pressure.queueDepth >= thresholds.depth) return "queue_depth";
	if (pressure.oldestWait >= thresholds.wait) return "queue_wait";

	return null;
}

/**
 * The most messages waiting for one server.
 */
export const QUEUE_CAPACITY = 500;

/**
 * The most gaps recorded in one write.
 */
export const GAP_BATCH_SIZE = 100;

/**
 * How long a gap may wait to be recorded with others, in milliseconds.
 */
export const GAP_DELAY_MS = 5_000;

/**
 * The most messages whose images wait for OpenAI after waiting too long for Jev, across all
 * servers.
 */
const LATE_CAPACITY = 500;

/**
 * The most of those checked at once. Jev's own pauses don't hold them back.
 */
const LATE_CONCURRENCY = 4;

/**
 * How long an idle server's queue is kept, in milliseconds.
 */
const IDLE_MS = 30 * 60_000;

/**
 * How long stopping waits for scans already running, in milliseconds.
 */
const STOP_WAIT_MS = 5_000;

/**
 * The scheduler's limits.
 */
export interface SchedulerSettings {
	/** How long a message may wait before it's given up on, in milliseconds. */
	readonly maxWaitMs: number;

	/** How many queued messages make a server shed load. */
	readonly gateDepth: number;

	/** How long a server keeps shedding load after the pressure ends, in milliseconds. */
	readonly gateCooldownMs: number;

	/** The most scans running at once, across all servers. */
	readonly maxConcurrency: number;
}

/**
 * What the scheduler works with.
 */
export interface SchedulerDependencies {
	/**
	 * Reads a server's scanning settings.
	 *
	 * @param guildId The server.
	 * @returns The settings, or null when it no longer scans.
	 */
	server(guildId: string): Promise<ScanServer | null>;

	/**
	 * Scans one message.
	 *
	 * @param job The message.
	 * @param server The server's settings.
	 * @param isGated Whether the server is shedding load.
	 * @returns What the scan did.
	 */
	scan(job: ScanJob, server: ScanServer, isGated: boolean): Promise<ScanResult>;

	/**
	 * Records gaps that have no signal.
	 *
	 * @param guildId The server.
	 * @param gaps The gaps.
	 * @returns A promise that resolves once they're stored.
	 */
	recordGaps(guildId: string, gaps: GapInput[]): Promise<unknown>;

	/**
	 * Lists messages that weren't scanned.
	 *
	 * @param guildId The server.
	 * @param skips The messages.
	 * @returns A promise that resolves once they're listed.
	 */
	recordSkips(guildId: string, skips: SkippedMessage[]): Promise<unknown>;

	/**
	 * Hears that a message was scanned.
	 *
	 * @param job The message.
	 * @param tookMs How long the scan took, in milliseconds.
	 */
	onScanned(job: ScanJob, tookMs: number): void;

	/**
	 * Hears that a message wasn't scanned.
	 *
	 * @param job The message.
	 * @param reason Why.
	 */
	onSkipped?(job: ScanJob, reason: DetectionGapReason): void;

	/**
	 * Reports an unexpected failure.
	 *
	 * @param error What went wrong.
	 * @param guildId The server.
	 */
	onError(error: unknown, guildId: string): void;

	/**
	 * Reads the clock.
	 *
	 * @returns The current time in milliseconds.
	 */
	now(): number;
}

/**
 * How a server's queue stands, as its moderators may be told it.
 */
export interface ScanQueueStatus {
	/** How many messages wait. */
	readonly waiting: number;

	/** How long the oldest has waited, in milliseconds, or null when none waits. */
	readonly oldestWaitMs: number | null;

	/** Why the server sheds load, or null when it doesn't. */
	readonly gate: GateReason | null;

	/** Whether Jev asked for no requests for now. */
	readonly isPaused: boolean;
}

/**
 * One server's waiting messages.
 */
interface GuildQueue {
	/** The messages, riskiest first. */
	readonly queue: RiskQueue<ScanJob>;

	/** The server's scans per minute. */
	readonly bucket: TokenBucket;

	/** Members' profiles, riskiest first, within their share of the queue. */
	readonly accounts: RiskQueue<ScanJob>;

	/** The share of the server's scans per minute profiles may take. */
	readonly accountBucket: TokenBucket;

	/** Whether the server sheds load. */
	readonly gate: AdaptiveGate;

	/** Gaps waiting to be recorded. */
	readonly gaps: GapInput[];

	/** Messages that weren't scanned, waiting to be listed. */
	readonly skips: SkippedMessage[];

	/** When the oldest unrecorded gap or skipped message was added. */
	gapsSince: number;

	/** When a message was last queued or scanned. */
	usedAt: number;

	/** How many of the server's scans are running. */
	running: number;
}

/**
 * Queues each server's messages and decides which to scan next: at the tier's rate, sharing the
 * worker's slots fairly between servers, and shedding load through OpenAI when a server falls
 * behind. Every message it gives up on is listed as skipped, in batches.
 */
export class ScanScheduler {
	/**
	 * Each server's queue. The one served longest ago comes first.
	 */
	private readonly _guilds = new Map<string, GuildQueue>();

	/**
	 * The scans in progress.
	 */
	private readonly _active = new Set<Promise<void>>();

	/**
	 * Messages that waited too long for Jev, whose images OpenAI still checks, the oldest first.
	 */
	private readonly _late: { readonly state: GuildQueue; readonly job: ScanJob }[] = [];

	/**
	 * The late checks in progress, kept apart so they don't take the scans' slots.
	 */
	private readonly _lateActive = new Set<Promise<void>>();

	/**
	 * The gap writes in progress.
	 */
	private readonly _writes = new Set<Promise<void>>();

	/**
	 * The scheduler's limits.
	 */
	private readonly _settings: SchedulerSettings;

	/**
	 * What the scheduler works with.
	 */
	private readonly _dependencies: SchedulerDependencies;

	/**
	 * Until when Jev asked for no requests, in milliseconds since the epoch.
	 */
	private _pausedUntil = 0;

	/**
	 * Whether the scheduler stopped taking messages.
	 */
	private _isStopped = false;

	/**
	 * @param settings The scheduler's limits.
	 * @param dependencies What the scheduler works with.
	 */
	public constructor(settings: SchedulerSettings, dependencies: SchedulerDependencies) {
		this._settings = settings;
		this._dependencies = dependencies;
	}

	/**
	 * Queues a message.
	 *
	 * @param job The message.
	 * @param scansPerMinute The server's tier limit.
	 */
	public enqueue(job: ScanJob, scansPerMinute: number): void {
		if (this._isStopped) return;

		const now = this._dependencies.now();
		const state = this._state(job.guildId, scansPerMinute);

		state.bucket.setRate(scansPerMinute, now);
		state.usedAt = now;

		if (job.accountShare === undefined) state.queue.push(job);
		else this._pushAccount(state, job, scansPerMinute, now);

		this._pump();
	}

	/**
	 * Gives up on messages that waited too long, records gaps that are due, and starts what can
	 * run. Called regularly.
	 */
	public tick(): void {
		const now = this._dependencies.now();

		for (const [guildId, state] of this._guilds) {
			state.queue.prune(now, this._settings.maxWaitMs);
			state.accounts.prune(now, this._settings.maxWaitMs);

			const waiting = state.gaps.length + state.skips.length;

			if (waiting >= GAP_BATCH_SIZE || (waiting && now - state.gapsSince >= GAP_DELAY_MS))
				this._record(guildId, state);

			if (
				!state.queue.size &&
				!state.accounts.size &&
				!state.gaps.length &&
				!state.skips.length &&
				!state.running &&
				now - state.usedAt >= IDLE_MS
			)
				this._guilds.delete(guildId);
		}

		this._pump();
	}

	/**
	 * Waits for every running scan and gap write.
	 *
	 * @returns A promise that resolves once nothing is in progress.
	 */
	public async settled(): Promise<void> {
		while (this._active.size || this._lateActive.size || this._writes.size)
			await Promise.all([...this._active, ...this._lateActive, ...this._writes]);
	}

	/**
	 * Lists the servers whose messages OpenAI checks first, as they stand.
	 *
	 * @returns The servers.
	 */
	public gated(): string[] {
		return [...this._guilds].flatMap(([guildId, state]) =>
			state.gate.reason === null ? [] : [guildId]
		);
	}

	/**
	 * Records that a message wasn't queued, as when sampling passed it over.
	 *
	 * @param job The message.
	 * @param reason Why.
	 * @param scansPerMinute The server's scans a minute.
	 */
	public skip(job: ScanJob, reason: DetectionGapReason, scansPerMinute: number): void {
		if (this._isStopped) return;

		const state = this._state(job.guildId, scansPerMinute);

		state.usedAt = this._dependencies.now();
		this._skip(state, job, reason);
	}

	/**
	 * Says how a server's queue stands.
	 *
	 * @param guildId The server.
	 * @returns Its queue, or an empty one when it has none.
	 */
	public status(guildId: string): ScanQueueStatus {
		const state = this._guilds.get(guildId);
		const now = this._dependencies.now();
		const oldest = state?.queue.oldestEnqueuedAt() ?? null;

		return {
			waiting: (state?.queue.size ?? 0) + (state?.accounts.size ?? 0),
			oldestWaitMs: oldest === null ? null : now - oldest,
			gate: state?.gate.reason ?? null,
			isPaused: now < this._pausedUntil
		};
	}

	/**
	 * Stops taking messages. Those still waiting are recorded as not checked, after running scans
	 * have had a moment to finish.
	 *
	 * @returns A promise that resolves once every gap is written.
	 */
	public async stop(): Promise<void> {
		this._isStopped = true;

		for (const state of this._guilds.values()) {
			let job: ScanJob | null;

			for (const queue of [state.queue, state.accounts])
				while ((job = queue.pop(this._dependencies.now(), Infinity)))
					this._skip(state, job, DetectionGapReason.Unavailable);
		}

		for (const { state, job } of this._late.splice(0))
			this._skip(state, job, DetectionGapReason.Unavailable);

		let timer: ReturnType<typeof setTimeout> | undefined;

		await Promise.race([
			Promise.all([...this._active, ...this._lateActive]),
			new Promise(resolve => (timer = setTimeout(resolve, STOP_WAIT_MS)))
		]);
		clearTimeout(timer);

		for (const [guildId, state] of this._guilds) this._record(guildId, state);

		await Promise.all(this._writes);
	}

	/**
	 * Gets a server's queue, creating it when it has none.
	 *
	 * @param guildId The server.
	 * @param scansPerMinute The server's tier limit.
	 * @returns The queue.
	 */
	private _state(guildId: string, scansPerMinute: number): GuildQueue {
		const existing = this._guilds.get(guildId);

		if (existing) return existing;

		const now = this._dependencies.now();
		const state: GuildQueue = {
			// Expired and overflowing messages both ran out of scanning room.
			queue: new RiskQueue<ScanJob>(QUEUE_CAPACITY, job => this._giveUp(state, job)),
			bucket: new TokenBucket(scansPerMinute, now),
			accounts: new RiskQueue<ScanJob>(QUEUE_CAPACITY, job =>
				this._skip(state, job, DetectionGapReason.OverBudget)
			),
			accountBucket: new TokenBucket(1, now),
			gate: new AdaptiveGate(),
			gaps: [],
			skips: [],
			gapsSince: now,
			usedAt: now,
			running: 0
		};

		this._guilds.set(guildId, state);

		return state;
	}

	/**
	 * Starts scans while there are free slots, taking one from each ready server in turn.
	 */
	private _pump(): void {
		while (!this._isStopped && this._active.size < this._settings.maxConcurrency) {
			const now = this._dependencies.now();

			if (now < this._pausedUntil) return;

			const ready = [...this._guilds].find(
				([, state]) =>
					state.bucket.msUntilToken(now) === 0 &&
					(state.queue.size > 0 || this._isAccountReady(state, now))
			);

			if (!ready) return;

			const [guildId, state] = ready;

			this._updateGate(state, now);

			const job = this._next(state, now);

			// To the back of the line, whether or not anything was left to scan.
			this._guilds.delete(guildId);
			this._guilds.set(guildId, state);

			if (!job) continue;

			state.bucket.take(now);

			if (job.accountShare !== undefined) state.accountBucket.take(now);

			state.usedAt = now;
			this._start(state, job);
		}
	}

	/**
	 * Queues a member's profile within its share of the queue and of the minute's scans. Past its
	 * share it's given up on.
	 *
	 * @param state The server's queue.
	 * @param job The profile.
	 * @param scansPerMinute The server's scans a minute.
	 * @param now The current time in milliseconds.
	 */
	private _pushAccount(
		state: GuildQueue,
		job: ScanJob,
		scansPerMinute: number,
		now: number
	): void {
		const share = (job.accountShare ?? 0) / 100;

		state.accountBucket.setRate(Math.max(1, Math.floor(scansPerMinute * share)), now);

		if (state.accounts.size >= Math.floor(QUEUE_CAPACITY * share))
			this._skip(state, job, DetectionGapReason.OverBudget);
		else state.accounts.push(job);
	}

	/**
	 * Checks whether a profile may be scanned now.
	 *
	 * @param state The server's queue.
	 * @param now The current time in milliseconds.
	 * @returns Whether one may.
	 */
	private _isAccountReady(state: GuildQueue, now: number): boolean {
		return state.accounts.size > 0 && state.accountBucket.msUntilToken(now) === 0;
	}

	/**
	 * Takes the next scan: the riskier of the next message and the next profile, the older first
	 * where they're as risky.
	 *
	 * @param state The server's queue.
	 * @param now The current time in milliseconds.
	 * @returns The scan, or null.
	 */
	private _next(state: GuildQueue, now: number): ScanJob | null {
		const { maxWaitMs } = this._settings;
		const message = state.queue.peek(now, maxWaitMs);
		const account = this._isAccountReady(state, now)
			? state.accounts.peek(now, maxWaitMs)
			: null;
		const isAccountFirst =
			account !== null &&
			(message === null ||
				account.risk > message.risk ||
				(account.risk === message.risk && account.enqueuedAt < message.enqueuedAt));

		return (isAccountFirst ? state.accounts : state.queue).pop(now, maxWaitMs);
	}

	/**
	 * Switches a server's gate by how far behind it is.
	 *
	 * @param state The server's queue.
	 * @param now The current time in milliseconds.
	 */
	private _updateGate(state: GuildQueue, now: number): void {
		const oldest = state.queue.oldestEnqueuedAt();

		state.gate.update(
			{
				queueDepth: state.queue.size,
				oldestWait: oldest === null ? 0 : now - oldest,
				rateLimited: now < this._pausedUntil
			},
			{
				depth: this._settings.gateDepth,
				wait: this._settings.maxWaitMs / 2,
				cooldown: this._settings.gateCooldownMs
			},
			now
		);
	}

	/**
	 * Runs one scan in the background.
	 *
	 * @param state The server's queue.
	 * @param job The message.
	 */
	private _start(state: GuildQueue, job: ScanJob): void {
		state.running += 1;

		const run = this._run(state, job)
			.catch((error: unknown) => {
				this._skip(state, job, DetectionGapReason.Failed);
				this._dependencies.onError(error, job.guildId);
			})
			.finally(() => {
				state.running -= 1;
				this._active.delete(run);
				this._pump();
			});

		this._active.add(run);
	}

	/**
	 * Gives up on Jev for a message. OpenAI still checks its images where the server has that on.
	 *
	 * @param state The server's queue.
	 * @param job The message.
	 */
	private _giveUp(state: GuildQueue, job: ScanJob): void {
		if (
			!job.backsUpImages ||
			!job.media.media.length ||
			this._isStopped ||
			this._late.length >= LATE_CAPACITY
		) {
			this._skip(state, job, DetectionGapReason.OverBudget);
			return;
		}

		job.isLate = true;
		this._late.push({ state, job });
		this._pumpLate();
	}

	/**
	 * Starts checking late messages' images while there's room.
	 */
	private _pumpLate(): void {
		while (!this._isStopped && this._lateActive.size < LATE_CONCURRENCY) {
			const next = this._late.shift();

			if (!next) return;

			const { state, job } = next;

			state.running += 1;

			const run = this._runLate(state, job)
				.catch((error: unknown) => {
					this._skip(state, job, DetectionGapReason.Failed);
					this._dependencies.onError(error, job.guildId);
				})
				.finally(() => {
					state.running -= 1;
					this._lateActive.delete(run);
					this._pumpLate();
				});

			this._lateActive.add(run);
		}
	}

	/**
	 * Has OpenAI check one late message's images.
	 *
	 * @param state The server's queue.
	 * @param job The message.
	 * @returns A promise that resolves once the check is handled.
	 */
	private async _runLate(state: GuildQueue, job: ScanJob): Promise<void> {
		const server = await this._dependencies.server(job.guildId);

		if (!server) return;

		const startedAt = this._dependencies.now();
		const result = await this._dependencies.scan(job, server, false);

		if (result.status === "scanned" || result.status === "unasked") {
			if (result.status === "scanned")
				this._dependencies.onScanned(job, this._dependencies.now() - startedAt);
			for (const gap of result.gaps) this._addGap(state, gap);
		} else
			this._skip(
				state,
				job,
				result.status === "skipped" ? result.reason : DetectionGapReason.OverBudget
			);
	}

	/**
	 * Runs one scan and handles what it says.
	 *
	 * @param state The server's queue.
	 * @param job The message.
	 * @returns A promise that resolves once the scan is handled.
	 */
	private async _run(state: GuildQueue, job: ScanJob): Promise<void> {
		const server = await this._dependencies.server(job.guildId);

		// Scanning was turned off while the message waited, so nothing more happens to it.
		if (!server) {
			state.bucket.refund();
			return;
		}

		const startedAt = this._dependencies.now();
		const result = await this._dependencies.scan(job, server, state.gate.reason !== null);

		if (result.status === "scanned") {
			this._dependencies.onScanned(job, this._dependencies.now() - startedAt);
			for (const gap of result.gaps) this._addGap(state, gap);
			return;
		}

		// Jev wasn't asked, so the server keeps its turn.
		state.bucket.refund();

		if (result.status === "unasked") {
			for (const gap of result.gaps) this._addGap(state, gap);
			return;
		}

		if (result.status === "skipped") {
			this._skip(state, job, result.reason);
			return;
		}

		const now = this._dependencies.now();

		this._pausedUntil = Math.max(this._pausedUntil, now + result.afterMs);
		this._updateGate(state, now);

		if (this._isStopped) this._skip(state, job, DetectionGapReason.Unavailable);
		else (job.accountShare === undefined ? state.queue : state.accounts).push(job);
	}

	/**
	 * Records that a message wasn't scanned.
	 *
	 * @param state The server's queue.
	 * @param job The message.
	 * @param reason Why.
	 */
	private _skip(state: GuildQueue, job: ScanJob, reason: DetectionGapReason): void {
		this._dependencies.onSkipped?.(job, reason);

		// A question given up on is missing from its message, which may have been scanned.
		if (job.asked) {
			this._addGap(state, messageGap(job.target, `custom_signal:${job.asked}`, reason));
			return;
		}

		// A profile isn't a message, so it has no place in the lists of those not scanned.
		if (job.target.account) {
			this._addGap(state, messageGap(job.target, ACCOUNT_TEXT_INPUT, reason));
			return;
		}

		this._startWaiting(state);
		state.skips.push({
			messageId: job.target.messageId,
			memberId: job.target.authorId,
			channelId: job.target.channelId,
			reason
		});
	}

	/**
	 * Adds a gap to the server's next batch.
	 *
	 * @param state The server's queue.
	 * @param gap The gap.
	 */
	private _addGap(state: GuildQueue, gap: GapInput): void {
		this._startWaiting(state);
		state.gaps.push(gap);
	}

	/**
	 * Notes when the first of a batch started waiting.
	 *
	 * @param state The server's queue.
	 */
	private _startWaiting(state: GuildQueue): void {
		if (!state.gaps.length && !state.skips.length) state.gapsSince = this._dependencies.now();
	}

	/**
	 * Writes a server's waiting gaps and skipped messages, in batches.
	 *
	 * @param guildId The server.
	 * @param state The server's queue.
	 */
	private _record(guildId: string, state: GuildQueue): void {
		while (state.gaps.length)
			this._write(
				guildId,
				this._dependencies.recordGaps(guildId, state.gaps.splice(0, GAP_BATCH_SIZE))
			);

		while (state.skips.length)
			this._write(
				guildId,
				this._dependencies.recordSkips(guildId, state.skips.splice(0, GAP_BATCH_SIZE))
			);
	}

	/**
	 * Tracks a write, reporting its failure.
	 *
	 * @param guildId The server.
	 * @param recording The write.
	 */
	private _write(guildId: string, recording: Promise<unknown>): void {
		const write: Promise<void> = recording
			.then(() => undefined)
			.catch((error: unknown) => this._dependencies.onError(error, guildId))
			.finally(() => this._writes.delete(write));

		this._writes.add(write);
	}
}
