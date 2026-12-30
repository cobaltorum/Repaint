import { SignalTextContentSchema } from "@repaint/config";
import {
	DB,
	DetectionCaseStatus,
	DetectionCloseReason,
	DetectionSubjectType,
	SignalSource
} from "@repaint/database";
import { Kysely, RawBuilder, sql } from "kysely";
import { EarlierFlagged } from "@lib/detection/content/Tracking.js";

/**
 * The most stored signals read while looking for earlier flagged messages. One message can have
 * several signals.
 */
const MAX_EARLIER_SIGNALS = 50;

/**
 * Names a UTC day, such as "2026-11-29".
 *
 * @param time The time.
 * @returns The day.
 */
export function utcDay(time: Date): string {
	return time.toISOString().slice(0, 10);
}

/**
 * The UTC month a time falls in, as the monthly AI budget names it.
 *
 * @param time The time.
 * @returns The month, such as "2026-12".
 */
export function utcMonth(time: Date): string {
	return time.toISOString().slice(0, 7);
}

/**
 * A message a flow may ask Jev about.
 */
export interface AskableMessage {
	/** The message. */
	readonly id: string;

	/** Its author. */
	readonly authorId: string;

	/** Its channel. */
	readonly channelId: string;

	/** Its text. */
	readonly text: string;

	/** When it was posted. */
	readonly createdAt: Date;

	/** The message it replies to, if any. */
	readonly referenceId: string | null;
}

/**
 * Reads and counts what scanning needs in the database. Every query names one server, so nothing
 * crosses between servers.
 */
export default class ScanStore {
	/**
	 * The database.
	 */
	private readonly _database: Kysely<DB>;

	/**
	 * @param database The database.
	 */
	public constructor(database: Kysely<DB>) {
		this._database = database;
	}

	/**
	 * Takes one scan from a server's budget for a day, if any is left. The count is added to in
	 * one statement, so two workers can't both take the last one.
	 *
	 * @param guildId The server.
	 * @param day The UTC day.
	 * @param limit The tier's scans per day.
	 * @param accountLimit For a profile, the most of the day's scans profiles may take.
	 * @returns The day's scans with this one, or null when none was left.
	 */
	public async takeDailyScan(
		guildId: string,
		day: string,
		limit: number,
		accountLimit?: number
	): Promise<number | null> {
		if (limit <= 0 || accountLimit === 0) return null;

		const isAccount = accountLimit !== undefined;
		const row = await this._database
			.insertInto("DetectionScanBudget")
			.values({ guild_id: guildId, day, scans: 1, account_scans: isAccount ? 1 : 0 })
			.onConflict(conflict => {
				const taken = conflict
					.columns(["guild_id", "day"])
					.doUpdateSet({
						scans: sql<number>`"DetectionScanBudget"."scans" + 1`,
						account_scans: sql<number>`"DetectionScanBudget"."account_scans" + ${isAccount ? 1 : 0}`
					})
					.where("DetectionScanBudget.scans", "<", limit);

				return accountLimit === undefined
					? taken
					: taken.where("DetectionScanBudget.account_scans", "<", accountLimit);
			})
			.returning("scans")
			.executeTakeFirst();

		return row?.scans ?? null;
	}

	/**
	 * Reads how many scans a server took on a day.
	 *
	 * @param guildId The server.
	 * @param day The UTC day.
	 * @returns The count.
	 */
	public async dailyScans(guildId: string, day: string): Promise<number> {
		const row = await this._database
			.selectFrom("DetectionScanBudget")
			.select("scans")
			.where("guild_id", "=", guildId)
			.where("day", "=", day)
			.executeTakeFirst();

		return row?.scans ?? 0;
	}

	/**
	 * Gives back a scan that was taken but not used. A day whose count is gone is left alone.
	 *
	 * @param guildId The server.
	 * @param day The UTC day it was taken from.
	 * @param isAccount Whether a profile took it.
	 * @returns A promise that resolves once it's given back.
	 */
	public async returnDailyScan(guildId: string, day: string, isAccount = false): Promise<void> {
		await this._database
			.updateTable("DetectionScanBudget")
			.set({
				scans: sql<number>`"DetectionScanBudget"."scans" - 1`,
				account_scans: sql<number>`greatest(0, "DetectionScanBudget"."account_scans" - ${isAccount ? 1 : 0})`
			})
			.where("guild_id", "=", guildId)
			.where("day", "=", day)
			.where("scans", ">", 0)
			.execute();
	}

	/**
	 * Gets how many Jev input tokens a server has used this month, over how many requests, and which
	 * share of its budget it's been told about.
	 *
	 * @param guildId The server.
	 * @param month The UTC month.
	 * @returns The tokens and the share, 0 when it hasn't used any.
	 */
	public async monthlyTokens(
		guildId: string,
		month: string
	): Promise<{ readonly tokens: number; readonly scans: number; readonly notified: number }> {
		const row = await this._database
			.selectFrom("DetectionTokenBudget")
			.select(["tokens", "scans", "notified"])
			.where("guild_id", "=", guildId)
			.where("month", "=", month)
			.executeTakeFirst();

		return { tokens: row?.tokens ?? 0, scans: row?.scans ?? 0, notified: row?.notified ?? 0 };
	}

	/**
	 * Adds the Jev input tokens a scan used to a server's month.
	 *
	 * @param guildId The server.
	 * @param month The UTC month.
	 * @param tokens The tokens used.
	 * @returns The month's total.
	 */
	public async addMonthlyTokens(
		guildId: string,
		month: string,
		tokens: number
	): Promise<number> {
		const row = await this._database
			.insertInto("DetectionTokenBudget")
			.values({ guild_id: guildId, month, tokens, scans: 1 })
			.onConflict(conflict =>
				conflict.columns(["guild_id", "month"]).doUpdateSet({
					tokens: sql<number>`"DetectionTokenBudget"."tokens" + ${tokens}`,
					scans: sql<number>`"DetectionTokenBudget"."scans" + 1`
				})
			)
			.returning("tokens")
			.executeTakeFirstOrThrow();

		return row.tokens;
	}

	/**
	 * Claims telling a server it reached a share of its monthly budget. Only one caller wins, so
	 * each share is announced once, however many workers see it.
	 *
	 * @param guildId The server.
	 * @param month The UTC month.
	 * @param share The share reached, in percent.
	 * @returns Whether this caller should announce it.
	 */
	public async claimTokenNotice(
		guildId: string,
		month: string,
		share: number
	): Promise<boolean> {
		const row = await this._database
			.updateTable("DetectionTokenBudget")
			.set({ notified: share })
			.where("guild_id", "=", guildId)
			.where("month", "=", month)
			.where("notified", "<", share)
			.returning("notified")
			.executeTakeFirst();

		return row !== undefined;
	}

	/**
	 * Deletes monthly budgets before a month.
	 *
	 * @param month The first UTC month to keep.
	 * @returns A promise that resolves once they're deleted.
	 */
	public async deleteTokenMonthsBefore(month: string): Promise<void> {
		await this._database
			.deleteFrom("DetectionTokenBudget")
			.where("month", "<", month)
			.execute();
	}

	/**
	 * Removes every server's counts for days before one. They only matter on their own day.
	 *
	 * @param day The first UTC day to keep.
	 * @returns A promise that resolves once they're removed.
	 */
	public async deleteScanDaysBefore(day: string): Promise<void> {
		await this._database.deleteFrom("DetectionScanBudget").where("day", "<", day).execute();
	}

	/**
	 * Gets earlier flagged messages by the same member or in the same channel: those whose content
	 * is still kept, and none from a case marked as a false positive.
	 *
	 * @param data The server, member, channel, the message being scanned, how far back to look,
	 * how many messages to return, and whether a flagged message may still be read, by where it
	 * was and who wrote it.
	 * @returns Their authors and text, newest first.
	 */
	public async earlierFlagged(data: {
		readonly guildId: string;
		readonly memberId: string;
		readonly channelId: string;
		readonly excludeMessageId: string;
		readonly since: Date;
		readonly limit: number;
		readonly isReadable?: (message: {
			readonly authorId: string;
			readonly channelId: string | null;
		}) => Promise<boolean>;
	}): Promise<EarlierFlagged[]> {
		const rows = await this._database
			.selectFrom("DetectionSignal as signal")
			.select([
				"signal.subject_id",
				"signal.member_id",
				"signal.channel_id",
				"signal.content"
			])
			.where("signal.guild_id", "=", data.guildId)
			.where("signal.source", "=", SignalSource.Content)
			.where("signal.subject_type", "=", DetectionSubjectType.Message)
			.where("signal.subject_id", "!=", data.excludeMessageId)
			.where("signal.content", "is not", null)
			.where("signal.observed_at", ">=", data.since)
			.where(eb =>
				eb.or([
					eb("signal.member_id", "=", data.memberId),
					eb("signal.channel_id", "=", data.channelId)
				])
			)
			// A false positive on any of a message's signals leaves the whole message out.
			.where(eb =>
				eb.not(
					eb.exists(
						eb
							.selectFrom("DetectionSignal as other")
							.innerJoin("DetectionCaseSignal as link", join =>
								join
									.onRef("link.guild_id", "=", "other.guild_id")
									.onRef("link.signal_id", "=", "other.id")
							)
							.innerJoin("DetectionCase as case", join =>
								join
									.onRef("case.guild_id", "=", "link.guild_id")
									.onRef("case.id", "=", "link.case_id")
							)
							.select("other.id")
							.whereRef("other.guild_id", "=", "signal.guild_id")
							.whereRef("other.subject_id", "=", "signal.subject_id")
							.where("case.status", "=", DetectionCaseStatus.Dismissed)
					)
				)
			)
			.orderBy("signal.observed_at", "desc")
			.orderBy("signal.id", "desc")
			.limit(MAX_EARLIER_SIGNALS)
			.execute();
		const messages = new Map<string, EarlierFlagged>();

		for (const row of rows) {
			if (messages.size >= data.limit) break;

			const content = SignalTextContentSchema.safeParse(row.content);

			if (messages.has(row.subject_id) || !row.member_id || !content.data?.text) continue;
			if (
				data.isReadable &&
				!(await data.isReadable({ authorId: row.member_id, channelId: row.channel_id }))
			)
				continue;

			messages.set(row.subject_id, {
				author_id: row.member_id,
				content: content.data.text
			});
		}

		return [...messages.values()];
	}

	/**
	 * Gets the kinds a message has findings of that an edit may report afresh: those every case
	 * that took them let go of with nothing done, dismissed or expired. A finding a case still
	 * holds, a moderator confirmed, or a flow acted on counts once, so an edit can't have the
	 * member punished for the same message twice. A case a finding moved on from is passed over.
	 *
	 * @param guildId The server.
	 * @param messageId The message.
	 * @returns The kinds.
	 */
	public async reviewedKinds(guildId: string, messageId: string): Promise<string[]> {
		const rows = await this._database
			.selectFrom("DetectionSignal as signal")
			.innerJoin("DetectionCaseSignal as link", join =>
				join
					.onRef("link.guild_id", "=", "signal.guild_id")
					.onRef("link.signal_id", "=", "signal.id")
			)
			.innerJoin("DetectionCase as case", join =>
				join
					.onRef("case.guild_id", "=", "link.guild_id")
					.onRef("case.id", "=", "link.case_id")
			)
			.select("signal.kind")
			.where("signal.guild_id", "=", guildId)
			.where("signal.source", "=", SignalSource.Content)
			.where("signal.subject_type", "=", DetectionSubjectType.Message)
			.where("signal.subject_id", "=", messageId)
			.groupBy("signal.kind")
			.having(() => allLetGo())
			.execute();

		return rows.map(row => row.kind);
	}

	/**
	 * Gets the kinds a profile value has findings of that may be reported afresh, as for an edited
	 * message.
	 *
	 * @param guildId The server.
	 * @param memberId The member.
	 * @param key The keyed hash of what was read.
	 * @returns The kinds.
	 */
	public async reviewedAccountKinds(
		guildId: string,
		memberId: string,
		key: string
	): Promise<string[]> {
		const rows = await this._database
			.selectFrom("DetectionSignal as signal")
			.innerJoin("DetectionCaseSignal as link", join =>
				join
					.onRef("link.guild_id", "=", "signal.guild_id")
					.onRef("link.signal_id", "=", "signal.id")
			)
			.innerJoin("DetectionCase as case", join =>
				join
					.onRef("case.guild_id", "=", "link.guild_id")
					.onRef("case.id", "=", "link.case_id")
			)
			.select("signal.kind")
			.where("signal.guild_id", "=", guildId)
			.where("signal.source", "=", SignalSource.Content)
			.where("signal.member_id", "=", memberId)
			.where("signal.idempotency_key", "like", `account:${memberId}:${key}:%`)
			.groupBy("signal.kind")
			.having(() => allLetGo())
			.execute();

		return rows.map(row => row.kind);
	}

	/**
	 * Gets the flagged messages of a case whose text is still kept and not deleted.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @param since The oldest kept.
	 * @returns The messages, the newest first.
	 */
	public async caseMessages(
		guildId: string,
		caseId: number,
		since: Date
	): Promise<AskableMessage[]> {
		const rows = await this._database
			.selectFrom("DetectionCaseSignal as link")
			.innerJoin("DetectionSignal as signal", join =>
				join
					.onRef("signal.guild_id", "=", "link.guild_id")
					.onRef("signal.id", "=", "link.signal_id")
			)
			.select([
				"signal.subject_id",
				"signal.member_id",
				"signal.channel_id",
				"signal.content",
				"signal.observed_at"
			])
			.where("link.guild_id", "=", guildId)
			.where("link.case_id", "=", caseId)
			.where("signal.subject_type", "=", DetectionSubjectType.Message)
			.where("signal.content", "is not", null)
			.where("signal.content_removed_at", "is", null)
			.where("signal.observed_at", ">=", since)
			.orderBy("signal.observed_at", "desc")
			.limit(MAX_EARLIER_SIGNALS)
			.execute();

		return rows.flatMap(row => {
			const parsed = SignalTextContentSchema.safeParse(row.content);

			return parsed.data?.text && row.member_id && row.channel_id
				? [
						{
							id: row.subject_id,
							authorId: row.member_id,
							channelId: row.channel_id,
							text: parsed.data.text,
							createdAt: row.observed_at,
							referenceId: null
						}
					]
				: [];
		});
	}

	/**
	 * Finds which messages already have a signal of a kind.
	 *
	 * @param guildId The server.
	 * @param messageIds The messages.
	 * @param kind The kind.
	 * @returns Those that do.
	 */
	public async messagesFound(
		guildId: string,
		messageIds: readonly string[],
		kind: string
	): Promise<Set<string>> {
		if (!messageIds.length) return new Set();

		const rows = await this._database
			.selectFrom("DetectionSignal")
			.select("subject_id")
			.where("guild_id", "=", guildId)
			.where("subject_type", "=", DetectionSubjectType.Message)
			.where("subject_id", "in", [...messageIds])
			.where("kind", "=", kind)
			.execute();

		return new Set(rows.map(row => row.subject_id));
	}

	/**
	 * Finds which messages have a signal whose content was withheld. Those messages are never sent
	 * to Jev as context.
	 *
	 * @param guildId The server.
	 * @param messageIds The messages to check.
	 * @returns The withheld ones.
	 */
	public async withheldMessageIds(
		guildId: string,
		messageIds: readonly string[]
	): Promise<Set<string>> {
		if (!messageIds.length) return new Set();

		const rows = await this._database
			.selectFrom("DetectionSignal")
			.select("subject_id")
			.where("guild_id", "=", guildId)
			.where("subject_type", "=", DetectionSubjectType.Message)
			.where("subject_id", "in", [...messageIds])
			.where(sql<boolean>`"evidence"->>'withheld' is not null`)
			.execute();

		return new Set(rows.map(row => row.subject_id));
	}
}

/**
 * Checks, for a group of a finding's cases, that every case let it go, dismissed or expired, with
 * those it moved on from passed over.
 *
 * @returns The check.
 */
function allLetGo(): RawBuilder<boolean> {
	const wasLetGo = sql<boolean>`"case"."status" in (${DetectionCaseStatus.Dismissed}, ${DetectionCaseStatus.Expired})`;
	const movedOn = sql<boolean>`coalesce("case"."close_reason" = ${DetectionCloseReason.Routed}, false)`;

	return sql<boolean>`bool_and(${wasLetGo} or ${movedOn}) and bool_or(${wasLetGo})`;
}
