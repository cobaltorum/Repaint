import { DB, DetectionCaseStatus, SignalSource } from "@repaint/database";
import { Kysely } from "kysely";
import { Sampler } from "@repaint/config";
import { ScanJob } from "@lib/detection/content/Scanner.js";
import { screenText } from "@lib/detection/content/Signals.js";
import { ModerationOutcome } from "@lib/detection/Types.js";

/**
 * The most avatars' fingerprints held.
 */
const MAX_HELD = 5_000;

/**
 * The size an avatar is read at: enough for a fingerprint.
 */
const AVATAR_SIZE = 128;

/**
 * Finds where Discord hosts an avatar, at the size read.
 *
 * @param userId The account.
 * @param avatar The avatar's hash.
 * @returns The URL.
 */
export function avatarURL(userId: string, avatar: string): string {
	return `https://cdn.discordapp.com/avatars/${userId}/${avatar}.png?size=${AVATAR_SIZE}`;
}

/**
 * Avatars' fingerprints, held by avatar so a raid sharing one picture reads it once.
 */
export class AvatarPrints {
	/**
	 * Each avatar's fingerprint, the least lately used first.
	 */
	private readonly _held = new Map<string, Promise<string | null>>();

	/**
	 * Reads a picture's fingerprint.
	 */
	private readonly _read: (url: string) => Promise<string | null>;

	/**
	 * @param read Reads a picture's fingerprint.
	 */
	public constructor(read: (url: string) => Promise<string | null>) {
		this._read = read;
	}

	/**
	 * Gets an avatar's fingerprint, read once and held.
	 *
	 * @param userId The account.
	 * @param avatar The avatar's hash.
	 * @returns The fingerprint, or null for a picture too plain to compare.
	 */
	public print(userId: string, avatar: string): Promise<string | null> {
		let print = this._held.get(avatar);

		if (print === undefined) {
			print = this._read(avatarURL(userId, avatar));
			print.catch(() => this._held.delete(avatar));
		} else this._held.delete(avatar);

		this._held.set(avatar, print);

		const oldest = this._held.keys().next();

		if (this._held.size > MAX_HELD && !oldest.done) this._held.delete(oldest.value);

		return print;
	}
}

/**
 * A day, in milliseconds.
 */
const DAY_MS = 86_400_000;

/**
 * How long a server's priority members are held, in milliseconds.
 */
const HELD_MS = 60_000;

/**
 * How many half-lives back confirmed cases are read: older ones count for almost nothing.
 */
const HALVINGS = 4;

/**
 * The reviewed cases every channel is assumed to have, so one dismissal doesn't mark it noisy.
 */
const PRIOR_CASES = 3;

/**
 * The most rows read for one server: a reviewed case for each of its channels.
 */
const MAX_ROWS = 20_000;

/**
 * The most servers held.
 */
const MAX_SERVERS = 10_000;

/**
 * How a server picks its priority members.
 */
export interface PriorityRules {
	/** The score at which a member is a priority. */
	readonly threshold: number;

	/** The days in which a confirmed case's part of the score halves. */
	readonly halfLifeDays: number;
}

/**
 * What a server's reviewed cases say: who's a priority, and how noisy each channel is.
 */
export interface ServerVerdicts {
	/**
	 * Checks whether a member's message in a channel goes first. A channel whose cases are often
	 * dismissed asks more of a member.
	 *
	 * @param memberId The member.
	 * @param channelId The channel.
	 * @returns Whether it does.
	 */
	isPriority(memberId: string, channelId: string): boolean;

	/**
	 * Gives the share of a channel's reviewed cases that were dismissed.
	 *
	 * @param channelId The channel.
	 * @returns The share, from 0 to 1.
	 */
	falseShare(channelId: string): number;
}

/**
 * Verdicts for a server whose cases couldn't be read.
 */
export const NO_VERDICTS: ServerVerdicts = { isPriority: () => false, falseShare: () => 0 };

/**
 * A reviewed case, with the channels its content signals came from.
 */
interface ReviewedCase {
	/** Its member, if any. */
	readonly memberId: string | null;

	/** Whether it was confirmed, rather than dismissed. */
	readonly isConfirmed: boolean;

	/** When it was closed, in milliseconds since 1970. */
	readonly closedAt: number;

	/** The channels of its content signals. */
	readonly channels: Set<string>;
}

/**
 * Each server's verdicts, from its reviewed cases. A member's confirmed cases add up, each halving
 * with age, and faster when its channels' cases are often dismissed; past the server's threshold
 * their messages are scanned first. Held a minute per server.
 */
export class Priorities {
	/**
	 * Each server's verdicts, as last read, and the rules they were read by.
	 */
	private readonly _held = new Map<
		string,
		{
			readonly verdicts: Promise<ServerVerdicts>;
			readonly until: number;
			readonly key: string;
		}
	>();

	/**
	 * The database.
	 */
	private readonly _database: Kysely<DB>;

	/**
	 * Reads the clock, in milliseconds.
	 */
	private readonly _now: () => number;

	/**
	 * @param database The database.
	 * @param now Reads the clock, in milliseconds.
	 */
	public constructor(database: Kysely<DB>, now: () => number) {
		this._database = database;
		this._now = now;
	}

	/**
	 * Gets a server's verdicts.
	 *
	 * @param guildId The server.
	 * @param rules How it picks priority members.
	 * @returns The verdicts.
	 */
	public read(guildId: string, rules: PriorityRules): Promise<ServerVerdicts> {
		const now = this._now();
		const key = `${rules.threshold}:${rules.halfLifeDays}`;
		const held = this._held.get(guildId);

		if (held && held.until > now && held.key === key) return held.verdicts;

		const verdicts = this._read(guildId, rules, now).catch((error: unknown) => {
			this._held.delete(guildId);
			throw error;
		});

		this._held.delete(guildId);
		this._held.set(guildId, { verdicts, until: now + HELD_MS, key });

		const oldest = this._held.keys().next();

		if (this._held.size > MAX_SERVERS && !oldest.done) this._held.delete(oldest.value);

		return verdicts;
	}

	/**
	 * Reads a server's verdicts.
	 *
	 * @param guildId The server.
	 * @param rules How it picks priority members.
	 * @param now The time, in milliseconds.
	 * @returns The verdicts.
	 */
	private async _read(
		guildId: string,
		rules: PriorityRules,
		now: number
	): Promise<ServerVerdicts> {
		const halfLife = rules.halfLifeDays * DAY_MS;
		const cases = await this._reviewed(guildId, now - HALVINGS * halfLife);
		const channels = new Map<string, { dismissed: number; reviewed: number }>();

		for (const reviewed of cases)
			for (const channelId of reviewed.channels) {
				const count = channels.get(channelId) ?? { dismissed: 0, reviewed: 0 };

				count.reviewed += 1;

				if (!reviewed.isConfirmed) count.dismissed += 1;

				channels.set(channelId, count);
			}

		const falseShare = (channelId: string): number => {
			const count = channels.get(channelId);

			return count ? count.dismissed / (count.reviewed + PRIOR_CASES) : 0;
		};
		const scores = new Map<string, number>();

		for (const reviewed of cases) {
			if (!reviewed.isConfirmed || !reviewed.memberId) continue;

			const shares = [...reviewed.channels].map(falseShare);
			const noise = shares.length
				? shares.reduce((total, share) => total + share, 0) / shares.length
				: 0;
			const age = Math.max(0, now - reviewed.closedAt);

			scores.set(
				reviewed.memberId,
				(scores.get(reviewed.memberId) ?? 0) +
					0.5 ** (age / (halfLife * (1 - noise / 2)))
			);
		}

		return {
			isPriority: (memberId, channelId) =>
				(scores.get(memberId) ?? 0) >= rules.threshold * (1 + falseShare(channelId)),
			falseShare
		};
	}

	/**
	 * Reads a server's cases reviewed lately, with the channels of their content signals.
	 *
	 * @param guildId The server.
	 * @param since The earliest close, in milliseconds since 1970.
	 * @returns The cases.
	 */
	private async _reviewed(guildId: string, since: number): Promise<ReviewedCase[]> {
		const rows = await this._database
			.selectFrom("DetectionCase as case")
			.leftJoin("DetectionCaseSignal as link", join =>
				join
					.onRef("link.guild_id", "=", "case.guild_id")
					.onRef("link.case_id", "=", "case.id")
			)
			.leftJoin("DetectionSignal as signal", join =>
				join
					.onRef("signal.guild_id", "=", "link.guild_id")
					.onRef("signal.id", "=", "link.signal_id")
					.on("signal.source", "=", SignalSource.Content)
			)
			.select(["case.id", "case.member_id", "case.status", "case.closed_at"])
			.select("signal.channel_id")
			.distinct()
			.where("case.guild_id", "=", guildId)
			.where("case.status", "in", [
				DetectionCaseStatus.Confirmed,
				DetectionCaseStatus.Dismissed
			])
			.where("case.closed_at", ">", new Date(since))
			.orderBy("case.closed_at", "desc")
			.limit(MAX_ROWS)
			.execute();
		const cases = new Map<number, ReviewedCase>();

		for (const row of rows) {
			if (!row.closed_at) continue;

			const known = cases.get(row.id) ?? {
				memberId: row.member_id,
				isConfirmed: row.status === DetectionCaseStatus.Confirmed,
				closedAt: row.closed_at.getTime(),
				channels: new Set<string>()
			};

			if (row.channel_id) known.channels.add(row.channel_id);

			cases.set(row.id, known);
		}

		return [...cases.values()];
	}
}

/**
 * A minute, in milliseconds.
 */
const MINUTE_MS = 60_000;

/**
 * How long sampling pauses after OpenAI limits Repaint, when it doesn't say, in milliseconds.
 */
const PAUSE_MS = MINUTE_MS;

/**
 * The minutes in a day of full minutes, so nothing is held back for later in it.
 */
const FULL_DAY_MINUTES = 2_880;

/**
 * OpenAI's categories that make a message hostile.
 */
const HOSTILE = ["harassment", "harassment/threatening", "hate", "hate/threatening", "violence"];

/**
 * What sampling a channel's mood works with.
 */
export interface SentimentDependencies {
	/** OpenAI, or null where it isn't set up. */
	readonly moderation: {
		/**
		 * Scores text.
		 *
		 * @param text The text.
		 * @returns OpenAI's answer.
		 */
		moderateText(text: string): Promise<ModerationOutcome>;
	} | null;

	/**
	 * Takes one of the instance's sampled requests for this minute.
	 *
	 * @returns Whether one was left.
	 */
	takeShare(): Promise<boolean>;

	/**
	 * Withholds a message found to be about a minor, as a scan would.
	 *
	 * @param job The message.
	 */
	withhold(job: ScanJob): void;

	/**
	 * Hears a message's hostility.
	 *
	 * @param job The message.
	 * @param score Its hostility, from 0 to 1.
	 */
	scored(job: ScanJob, score: number): void;

	/**
	 * Checks whether a message is still there and not withheld.
	 *
	 * @param job The message.
	 * @returns Whether it is.
	 */
	isKept(job: ScanJob): boolean;

	/**
	 * Reads the clock.
	 *
	 * @returns The time, in milliseconds.
	 */
	now(): number;

	/**
	 * Draws a number from 0 to 1, for tests.
	 *
	 * @returns The number.
	 */
	random?(): number;
}

/**
 * Samples OpenAI's scores of a server's messages, to tell whether a channel is turning hostile. A
 * scan's own answer is used where there is one; otherwise a few messages a minute are asked about,
 * shared among channels, within the instance's share of OpenAI. Only numbers are kept.
 */
export class Sentiment {
	/**
	 * Shares each server's samples among its channels.
	 */
	private readonly _sampler: Sampler;

	/**
	 * Each server's samples this minute.
	 */
	private readonly _taken = new Map<string, { minute: number; count: number }>();

	/**
	 * What sampling works with.
	 */
	private readonly _dependencies: SentimentDependencies;

	/**
	 * When sampling may ask OpenAI again, after it limited Repaint.
	 */
	private _pausedUntil = 0;

	/**
	 * @param dependencies What sampling works with.
	 */
	public constructor(dependencies: SentimentDependencies) {
		this._dependencies = dependencies;
		this._sampler = new Sampler(dependencies.random);
	}

	/**
	 * Hears any answer OpenAI gave, pausing sampling while OpenAI limits Repaint.
	 *
	 * @param outcome The answer.
	 */
	public heard(outcome: ModerationOutcome): void {
		if (outcome.ok || outcome.failure.kind !== "rate_limited") return;

		this._pausedUntil = this._dependencies.now() + (outcome.failure.retryAfterMs ?? PAUSE_MS);
	}

	/**
	 * Considers a message for its channel's mood.
	 *
	 * @param job The message.
	 * @param perMinute The most of the server's messages asked about a minute.
	 * @returns A promise that resolves once it's scored or passed over.
	 */
	public async consider(job: ScanJob, perMinute: number): Promise<void> {
		const answered = job.screening.moderated;

		// A scan already asked, so the answer costs nothing more.
		if (answered) {
			this._score(job, answered);
			return;
		}

		const { moderation } = this._dependencies;
		const { text, channelId } = job.target;

		if (!moderation || !text || job.screening.withheld || !this._dependencies.isKept(job))
			return;
		if (this._dependencies.now() < this._pausedUntil) return;
		if (!this._take(job.guildId, channelId, perMinute)) return;
		if (!(await this._dependencies.takeShare())) return;
		// The share took a moment to ask for, in which the message may have gone.
		if (!this._dependencies.isKept(job)) return;

		const outcome = await moderation.moderateText(text);

		this.heard(outcome);

		if (screenText(outcome) === "flagged") {
			job.screening.withheld = "sexual_minors";
			this._dependencies.withhold(job);
		}

		this._score(job, outcome);
	}

	/**
	 * Hears a message's hostility from OpenAI's answer.
	 *
	 * @param job The message.
	 * @param outcome The answer.
	 */
	private _score(job: ScanJob, outcome: ModerationOutcome): void {
		if (!outcome.ok) return;

		this._dependencies.scored(
			job,
			Math.max(0, ...HOSTILE.map(category => outcome.scores[category] ?? 0))
		);
	}

	/**
	 * Decides whether a message is asked about, within the server's samples a minute.
	 *
	 * @param guildId The server.
	 * @param channelId The channel.
	 * @param perMinute The server's samples a minute.
	 * @returns Whether it's asked about.
	 */
	private _take(guildId: string, channelId: string, perMinute: number): boolean {
		const now = this._dependencies.now();
		const isPicked = this._sampler.pick(
			{ guildId, channelId, risk: 0.5, isPriority: false, falseShare: 0 },
			{ perMinute, perDay: perMinute * FULL_DAY_MINUTES },
			now
		);
		const minute = Math.floor(now / MINUTE_MS);
		const taken = this._taken.get(guildId);
		const count = taken?.minute === minute ? taken.count : 0;

		if (!isPicked || count >= perMinute) return false;

		this._taken.delete(guildId);
		this._taken.set(guildId, { minute, count: count + 1 });

		const oldest = this._taken.keys().next();

		if (this._taken.size > MAX_SERVERS && !oldest.done) this._taken.delete(oldest.value);

		return true;
	}
}
