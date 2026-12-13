import { caseSubjectFor } from "@repaint/config";
import {
	DB,
	DetectionCase,
	DetectionCaseEventType,
	DetectionCaseStatus,
	DetectionGapReason,
	DetectionSkip,
	DetectionSubjectType,
	nextId
} from "@repaint/database";
import { Kysely, RawBuilder, sql } from "kysely";
import { SYSTEM_ACTOR, writeEvent } from "@lib/detection/Cases.js";
import { MESSAGE_TEXT_INPUT } from "@lib/detection/content/Scanner.js";
import { GuildTransaction, json } from "@lib/detection/Transaction.js";
import {
	SKIP_DAY_BYTES,
	SKIP_ID_BYTES,
	SKIP_ROW_BYTES,
	eventBytes,
	DetectionGuildContext
} from "@lib/detection/Types.js";

/**
 * The most messages one row lists.
 */
export const MAX_ROW_MESSAGES = 500;

/**
 * The most rows a new case reads for its notes.
 */
const MAX_OPENING_ROWS = 200;

/**
 * The most notes a new case is given.
 */
const MAX_OPENING_NOTES = 50;

/**
 * How many rows are dropped at a time to keep within the share.
 */
const DROP_BATCH = 100;

/**
 * How far below its share a server's lists are brought once they pass it.
 */
const SHARE_TARGET = 0.9;

/**
 * An hour, in milliseconds.
 */
const HOUR_MS = 3_600_000;

/**
 * Discord's epoch, in milliseconds.
 */
const DISCORD_EPOCH = 1_420_070_400_000n;

/**
 * A Discord ID.
 */
const SNOWFLAKE = /^\d{1,20}$/;

/**
 * A message that wasn't scanned, and why.
 */
export interface SkippedMessage {
	/** The message. */
	readonly messageId: string;

	/** Its author. */
	readonly memberId: string;

	/** Its channel. */
	readonly channelId: string;

	/** Why it wasn't scanned. */
	readonly reason: DetectionGapReason;
}

/**
 * Skipped messages of one member, channel, hour, and reason.
 */
interface Group {
	/** The member. */
	readonly memberId: string;

	/** The channel. */
	readonly channelId: string;

	/** The hour they were posted in. */
	readonly hour: Date;

	/** Why they weren't scanned. */
	readonly reason: DetectionGapReason;

	/** The messages. */
	readonly ids: string[];
}

/**
 * Skipped messages a case's history notes, by channel, hour, and reason.
 */
type Note = Omit<Group, "memberId">;

/**
 * Gets the hour a message was posted in, from its ID.
 *
 * @param messageId The message.
 * @returns The start of the hour.
 */
export function messageHour(messageId: string): Date {
	const posted = Number((BigInt(messageId) >> 22n) + DISCORD_EPOCH);

	return new Date(Math.floor(posted / HOUR_MS) * HOUR_MS);
}

/**
 * Lists skipped messages by member, channel, hour, and reason, and notes them on open cases they
 * concern. A server's lists take up to its share of detection storage; past it, and with storage
 * full, only daily counts are kept.
 *
 * @param transaction The server's transaction.
 * @param context The server's settings and limits.
 * @param skips The messages.
 * @returns Whether storage was too full to list some.
 */
export async function recordSkips(
	transaction: GuildTransaction,
	context: DetectionGuildContext,
	skips: readonly SkippedMessage[]
): Promise<{ isStorageFull: boolean }> {
	const listed: Group[] = [];
	let isStorageFull = false;
	let added = 0;

	for (const group of groupSkips(skips)) {
		const bytes = await listGroup(transaction, context, group);

		if (bytes === null) {
			isStorageFull = true;
			continue;
		}

		if (!bytes) continue;

		added += bytes;
		listed.push(group);
	}

	await noteOnOpenCases(transaction, context, listed);
	await addListed(transaction, added);
	await keepWithinShare(transaction, context);

	return { isStorageFull };
}

/**
 * Notes on a new case the skipped messages it concerns, leaving out those another case holds.
 *
 * @param transaction The server's transaction.
 * @param row The new case.
 * @param incomingSignalIds The signals it opened with.
 * @param isMemberFlow Whether its flow gathers by member.
 * @returns A promise that resolves once they're noted.
 */
export async function noteSkipsOnNewCase(
	transaction: GuildTransaction,
	row: DetectionCase,
	incomingSignalIds: readonly number[],
	isMemberFlow: boolean
): Promise<void> {
	const { subject_type: type, subject_id: id, member_id: memberId } = row;

	if (type === DetectionSubjectType.Server) return;
	if (type === DetectionSubjectType.Member && !isMemberFlow) return;

	let query = transaction.trx
		.selectFrom("DetectionSkip")
		.selectAll()
		.where("guild_id", "=", transaction.guildId);

	if (type === DetectionSubjectType.Member) query = query.where("member_id", "=", id);
	if (type === DetectionSubjectType.Channel) query = query.where("channel_id", "=", id);
	if (type === DetectionSubjectType.Message) {
		if (memberId !== null) query = query.where("member_id", "=", memberId);

		query = query
			.where("hour", "=", messageHour(id))
			.where(sql<boolean>`${id} = any("message_ids")`);
	}

	const rows = await query
		.orderBy("hour", "desc")
		.orderBy("created_at", "desc")
		.limit(MAX_OPENING_ROWS)
		.execute();

	if (!rows.length) return;

	const isMessage = type === DetectionSubjectType.Message;
	const held = await heldElsewhere(transaction, row, incomingSignalIds);
	const notes = mergeNotes(
		rows.map(skip => ({
			channelId: skip.channel_id,
			hour: skip.hour,
			reason: skip.reason,
			ids: (isMessage ? [id] : skip.message_ids).filter(message => !held.has(message))
		}))
	);

	for (const note of notes.slice(0, MAX_OPENING_NOTES).reverse())
		await writeNote(transaction, row, note);
}

/**
 * Takes messages off the lists of those not scanned, as when they're scanned after all.
 *
 * @param transaction The server's transaction.
 * @param messages The messages.
 * @returns A promise that resolves once they're taken off.
 */
export async function unlistSkips(
	transaction: GuildTransaction,
	messages: readonly Omit<SkippedMessage, "reason">[]
): Promise<void> {
	for (const message of messages) {
		const rows = await transaction.trx
			.selectFrom("DetectionSkip")
			.selectAll()
			.where("guild_id", "=", transaction.guildId)
			.where("member_id", "=", message.memberId)
			.where("channel_id", "=", message.channelId)
			.where("hour", "=", messageHour(message.messageId))
			.where(sql<boolean>`${message.messageId} = any("message_ids")`)
			.execute();

		for (const row of rows) {
			const kept = row.message_ids.filter(id => id !== message.messageId);

			if (!kept.length) {
				await remove(transaction, [row]);
				continue;
			}

			await transaction.trx
				.updateTable("DetectionSkip")
				.set({ message_ids: kept, size: row.size - SKIP_ID_BYTES })
				.where("guild_id", "=", transaction.guildId)
				.where("id", "=", row.id)
				.execute();

			transaction.usedBytes -= SKIP_ID_BYTES;
			await addListed(transaction, -SKIP_ID_BYTES);
		}
	}
}

/**
 * Finds why the given messages weren't scanned.
 *
 * @param database The database.
 * @param guildId The server.
 * @param messages The messages, with their authors where known.
 * @returns The reasons.
 */
export async function skipReasons(
	database: Kysely<DB>,
	guildId: string,
	messages: readonly { readonly id: string; readonly authorId: string | null }[]
): Promise<DetectionGapReason[]> {
	const known = messages.filter(message => SNOWFLAKE.test(message.id));

	if (!known.length) return [];

	const rows = await database
		.selectFrom("DetectionSkip")
		.select("reason")
		.distinct()
		.where("guild_id", "=", guildId)
		.where(eb =>
			eb.or(
				known.map(message =>
					eb.and([
						...(message.authorId ? [eb("member_id", "=", message.authorId)] : []),
						eb("hour", "=", messageHour(message.id)),
						sql<boolean>`${message.id} = any("message_ids")`
					])
				)
			)
		)
		.execute();

	return rows.map(row => row.reason);
}

/**
 * Counts a server's skipped messages that are no longer listed.
 *
 * @param database The database.
 * @param guildId The server.
 * @returns How many.
 */
export async function unlistedSkips(database: Kysely<DB>, guildId: string): Promise<number> {
	const row = await database
		.selectFrom("DetectionSkipDay")
		.select(eb => eb.fn.sum<string>("messages").as("messages"))
		.where("guild_id", "=", guildId)
		.executeTakeFirst();

	return Number(row?.messages ?? 0);
}

/**
 * Drops a server's oldest lists for its cleanup, keeping their daily counts.
 *
 * @param transaction The server's transaction.
 * @param createdBefore Only lists older than this.
 * @param limit The most rows.
 * @returns How many were dropped.
 */
export async function dropSkips(
	transaction: GuildTransaction,
	createdBefore: Date,
	limit: number
): Promise<number> {
	const rows = await oldest(transaction, limit, createdBefore);

	await drop(transaction, rows);

	return rows.length;
}

/**
 * Deletes a server's lists and daily counts past retention.
 *
 * @param transaction The server's transaction.
 * @param createdBefore Only what's older than this.
 * @param limit The most rows.
 * @returns How many lists were deleted.
 */
export async function expireSkips(
	transaction: GuildTransaction,
	createdBefore: Date,
	limit: number
): Promise<number> {
	const rows = await oldest(transaction, limit, createdBefore);

	await remove(transaction, rows);

	const days = await transaction.trx
		.deleteFrom("DetectionSkipDay")
		.where("guild_id", "=", transaction.guildId)
		.where("day", "<", utcDay(createdBefore))
		.returning("day")
		.execute();

	transaction.usedBytes -= days.length * SKIP_DAY_BYTES;

	return rows.length;
}

/**
 * Adds a group's new messages to its rows, or counts them by day when storage is full.
 *
 * @param transaction The server's transaction.
 * @param context The server's settings and limits.
 * @param group The messages.
 * @returns The bytes listed, 0 when all were listed already, or null when storage was full.
 */
async function listGroup(
	transaction: GuildTransaction,
	context: DetectionGuildContext,
	group: Group
): Promise<number | null> {
	const last = await transaction.trx
		.selectFrom("DetectionSkip")
		.select(["id", "part", "message_ids", "size"])
		.where("guild_id", "=", transaction.guildId)
		.where("member_id", "=", group.memberId)
		.where("channel_id", "=", group.channelId)
		.where("hour", "=", group.hour)
		.where("reason", "=", group.reason)
		.orderBy("part", "desc")
		.limit(1)
		.executeTakeFirst();
	const known = new Set(last?.message_ids);
	const fresh = group.ids.filter(id => !known.has(id));

	if (!fresh.length) return 0;

	const appended = fresh.slice(0, last ? MAX_ROW_MESSAGES - known.size : 0);
	const rows: string[][] = [];

	for (let from = appended.length; from < fresh.length; from += MAX_ROW_MESSAGES)
		rows.push(fresh.slice(from, from + MAX_ROW_MESSAGES));

	const bytes = fresh.length * SKIP_ID_BYTES + rows.length * SKIP_ROW_BYTES;

	if (transaction.usedBytes + bytes > context.limit("detection_storage_bytes")) {
		await countDropped(transaction, [{ ...group, message_ids: fresh }]);
		return null;
	}

	if (last && appended.length)
		await transaction.trx
			.updateTable("DetectionSkip")
			.set({
				message_ids: [...last.message_ids, ...appended],
				size: last.size + appended.length * SKIP_ID_BYTES
			})
			.where("guild_id", "=", transaction.guildId)
			.where("id", "=", last.id)
			.execute();

	for (const [index, ids] of rows.entries())
		await transaction.trx
			.insertInto("DetectionSkip")
			.values({
				guild_id: transaction.guildId,
				id: await nextId(transaction.trx, transaction.guildId, "DetectionSkip"),
				member_id: group.memberId,
				channel_id: group.channelId,
				hour: group.hour,
				reason: group.reason,
				part: (last?.part ?? -1) + index + 1,
				message_ids: ids,
				created_at: transaction.now,
				size: SKIP_ROW_BYTES + ids.length * SKIP_ID_BYTES
			})
			.execute();

	transaction.usedBytes += bytes;
	group.ids.splice(0, group.ids.length, ...fresh);

	return bytes;
}

/**
 * Gets a time's UTC day.
 *
 * @param time The time.
 * @returns The day, such as "2026-11-29".
 */
function utcDay(time: Date): string {
	return time.toISOString().slice(0, 10);
}

/**
 * Groups skipped messages by member, channel, hour, and reason, leaving out any with odd IDs.
 *
 * @param skips The messages.
 * @returns The groups.
 */
function groupSkips(skips: readonly SkippedMessage[]): Group[] {
	const groups = new Map<string, Group>();

	for (const skip of skips) {
		if (![skip.messageId, skip.memberId, skip.channelId].every(id => SNOWFLAKE.test(id)))
			continue;

		const hour = messageHour(skip.messageId);
		const key = `${skip.memberId}:${skip.channelId}:${hour.getTime()}:${skip.reason}`;
		const group = groups.get(key) ?? {
			memberId: skip.memberId,
			channelId: skip.channelId,
			hour,
			reason: skip.reason,
			ids: []
		};

		if (!group.ids.includes(skip.messageId)) group.ids.push(skip.messageId);

		groups.set(key, group);
	}

	return [...groups.values()];
}

/**
 * Merges notes of the same channel, hour, and reason, leaving out empty ones.
 *
 * @param notes The notes.
 * @returns The merged notes.
 */
function mergeNotes(notes: readonly Note[]): Note[] {
	const merged = new Map<string, Note>();

	for (const note of notes) {
		if (!note.ids.length) continue;

		const key = `${note.channelId}:${note.hour.getTime()}:${note.reason}`;
		const known = merged.get(key);

		if (known) known.ids.push(...note.ids);
		else merged.set(key, { ...note, ids: [...note.ids] });
	}

	return [...merged.values()];
}

/**
 * Makes a list of IDs something Postgres can test a column against.
 *
 * @param ids The IDs.
 * @returns The list.
 */
function among(ids: readonly string[]): RawBuilder<string> {
	return sql<string>`(select jsonb_array_elements_text(${json(ids)}))`;
}

/**
 * Notes newly listed messages on the open cases they concern: a channel's, a message's, and a
 * member's in a flow that gathers by member.
 *
 * @param transaction The server's transaction.
 * @param context The server's settings.
 * @param groups The newly listed messages.
 * @returns A promise that resolves once they're noted.
 */
async function noteOnOpenCases(
	transaction: GuildTransaction,
	context: DetectionGuildContext,
	groups: readonly Group[]
): Promise<void> {
	if (!groups.length) return;

	const members = [...new Set(groups.map(group => group.memberId))];
	const channels = [...new Set(groups.map(group => group.channelId))];
	const messages = groups.flatMap(group => group.ids);
	const cases = await transaction.trx
		.selectFrom("DetectionCase")
		.selectAll()
		.where("guild_id", "=", transaction.guildId)
		.where("status", "=", DetectionCaseStatus.Open)
		.where(eb =>
			eb.or([
				eb.and([
					eb("subject_type", "=", DetectionSubjectType.Member),
					eb("subject_id", "in", members)
				]),
				eb.and([
					eb("subject_type", "=", DetectionSubjectType.Channel),
					eb("subject_id", "in", channels)
				]),
				eb.and([
					eb("subject_type", "=", DetectionSubjectType.Message),
					eb("subject_id", "in", among(messages))
				])
			])
		)
		.execute();

	for (const row of cases)
		for (const note of mergeNotes(notesFor(context, row, groups)))
			await writeNote(transaction, row, note);
}

/**
 * Picks the newly listed messages an open case concerns.
 *
 * @param context The server's settings.
 * @param row The case.
 * @param groups The newly listed messages.
 * @returns Its notes.
 */
function notesFor(
	context: DetectionGuildContext,
	row: DetectionCase,
	groups: readonly Group[]
): Note[] {
	const flow = context.config.flows.find(candidate => candidate.id === row.flow_id);

	return groups.flatMap(group => {
		if (row.subject_type === DetectionSubjectType.Channel)
			return group.channelId === row.subject_id ? [group] : [];

		if (row.subject_type === DetectionSubjectType.Message)
			return group.ids.includes(row.subject_id)
				? [{ ...group, ids: [row.subject_id] }]
				: [];

		// A message counts toward its author's case only in a flow that gathers by member.
		const about = caseSubjectFor(flow ?? { case_subject: "member" }, {
			subject: { type: DetectionSubjectType.Message, id: group.ids[0] ?? "" },
			memberId: group.memberId
		});

		return about.type === row.subject_type && about.id === row.subject_id ? [group] : [];
	});
}

/**
 * Writes a case's history entry for skipped messages of a channel, hour, and reason, or adds to
 * the one it has.
 *
 * @param transaction The server's transaction.
 * @param row The case.
 * @param note The messages.
 * @returns A promise that resolves once it's written.
 */
async function writeNote(
	transaction: GuildTransaction,
	row: DetectionCase,
	note: Note
): Promise<void> {
	const hour = note.hour.toISOString();
	const entry = await transaction.trx
		.selectFrom("DetectionCaseEvent")
		.select(["id", "data", "size"])
		.where("guild_id", "=", transaction.guildId)
		.where("case_id", "=", row.id)
		.where("type", "=", DetectionCaseEventType.CoverageGap)
		.where(sql<boolean>`"data"->>'input' = ${MESSAGE_TEXT_INPUT}`)
		.where(sql<boolean>`"data"->>'reason' = ${note.reason}`)
		.where(sql<boolean>`"data"->>'channel_id' = ${note.channelId}`)
		.where(sql<boolean>`"data"->>'hour' = ${hour}`)
		.limit(1)
		.executeTakeFirst();

	if (!entry) {
		await writeEvent(transaction, row, DetectionCaseEventType.CoverageGap, SYSTEM_ACTOR, {
			input: MESSAGE_TEXT_INPUT,
			reason: note.reason,
			producer: "content",
			observed_at: transaction.now.toISOString(),
			channel_id: note.channelId,
			hour,
			messages: note.ids.slice(0, MAX_ROW_MESSAGES),
			count: note.ids.length
		});
		return;
	}

	const data: unknown = entry.data;
	const listed = readList(data, "messages");
	const counted = typeof data === "object" && data !== null ? Reflect.get(data, "count") : null;
	const known = new Set(listed);
	const fresh = note.ids.filter(id => !known.has(id));

	if (!fresh.length) return;

	const next = {
		...(typeof data === "object" && data !== null ? data : {}),
		messages: [...known, ...fresh].slice(0, MAX_ROW_MESSAGES),
		count: (typeof counted === "number" ? counted : known.size) + fresh.length
	};
	const size = eventBytes(next);

	await transaction.trx
		.updateTable("DetectionCaseEvent")
		.set({ data: json(next), size })
		.where("guild_id", "=", transaction.guildId)
		.where("id", "=", entry.id)
		.execute();

	transaction.usedBytes += size - entry.size;
}

/**
 * Reads a list of strings from an entry's data.
 *
 * @param data The data.
 * @param key The list's key.
 * @returns The strings.
 */
function readList(data: unknown, key: string): string[] {
	const value: unknown =
		typeof data === "object" && data !== null ? Reflect.get(data, key) : undefined;

	return Array.isArray(value) ? value.filter(item => typeof item === "string") : [];
}

/**
 * Finds the messages about a new case's subject that other cases hold as signals, apart from the
 * new case's own.
 *
 * @param transaction The server's transaction.
 * @param row The new case.
 * @param incomingSignalIds The new case's signals.
 * @returns The messages held elsewhere.
 */
async function heldElsewhere(
	transaction: GuildTransaction,
	row: DetectionCase,
	incomingSignalIds: readonly number[]
): Promise<ReadonlySet<string>> {
	const column =
		row.subject_type === DetectionSubjectType.Member
			? "signal.member_id"
			: row.subject_type === DetectionSubjectType.Channel
				? "signal.channel_id"
				: "signal.subject_id";
	const rows = await transaction.trx
		.selectFrom("DetectionCaseSignal as link")
		.innerJoin("DetectionSignal as signal", join =>
			join
				.onRef("signal.guild_id", "=", "link.guild_id")
				.onRef("signal.id", "=", "link.signal_id")
		)
		.select("signal.subject_id")
		.distinct()
		.where("link.guild_id", "=", transaction.guildId)
		.where("signal.subject_type", "=", DetectionSubjectType.Message)
		.where(column, "=", row.subject_id)
		.execute();
	const taken = incomingSignalIds.length
		? await transaction.trx
				.selectFrom("DetectionSignal")
				.select("subject_id")
				.where("guild_id", "=", transaction.guildId)
				.where("id", "in", [...incomingSignalIds])
				.where("subject_type", "=", DetectionSubjectType.Message)
				.execute()
		: [];
	const own = new Set(taken.map(signal => signal.subject_id));

	return new Set(rows.map(signal => signal.subject_id).filter(id => !own.has(id)));
}

/**
 * Drops a server's oldest lists, keeping their daily counts, once they pass their share of
 * detection storage, until they're a little under it.
 *
 * @param transaction The server's transaction.
 * @param context The server's settings and limits.
 * @returns A promise that resolves once they fit.
 */
async function keepWithinShare(
	transaction: GuildTransaction,
	context: DetectionGuildContext
): Promise<void> {
	const share =
		(context.limit("detection_storage_bytes") *
			context.config.content_analysis.skipped_storage_percent) /
		100;
	const total = await transaction.trx
		.selectFrom("DetectionSkipTotal")
		.select("bytes")
		.where("guild_id", "=", transaction.guildId)
		.executeTakeFirst();
	let over = Number(total?.bytes ?? 0) - share;

	if (over <= 0) return;

	over += share * (1 - SHARE_TARGET);

	while (over > 0) {
		const rows = await oldest(transaction, DROP_BATCH);

		if (!rows.length) return;

		const dropped: DetectionSkip[] = [];

		for (const row of rows) {
			if (over <= 0) break;

			dropped.push(row);
			over -= row.size;
		}

		await drop(transaction, dropped);
	}
}

/**
 * Reads a server's oldest lists.
 *
 * @param transaction The server's transaction.
 * @param limit The most rows.
 * @param createdBefore Only those older than this, if given.
 * @returns The rows.
 */
function oldest(
	transaction: GuildTransaction,
	limit: number,
	createdBefore?: Date
): Promise<DetectionSkip[]> {
	let query = transaction.trx
		.selectFrom("DetectionSkip")
		.selectAll()
		.where("guild_id", "=", transaction.guildId);

	if (createdBefore) query = query.where("created_at", "<", createdBefore);

	return query.orderBy("created_at").orderBy("id").limit(limit).execute();
}

/**
 * Drops lists, keeping their daily counts.
 *
 * @param transaction The server's transaction.
 * @param rows The lists.
 * @returns A promise that resolves once they're dropped.
 */
async function drop(transaction: GuildTransaction, rows: readonly DetectionSkip[]): Promise<void> {
	await countDropped(transaction, rows);
	await remove(transaction, rows);
}

/**
 * Deletes lists.
 *
 * @param transaction The server's transaction.
 * @param rows The lists.
 * @returns A promise that resolves once they're deleted.
 */
async function remove(
	transaction: GuildTransaction,
	rows: readonly DetectionSkip[]
): Promise<void> {
	if (!rows.length) return;

	const bytes = rows.reduce((total, row) => total + row.size, 0);

	await transaction.trx
		.deleteFrom("DetectionSkip")
		.where("guild_id", "=", transaction.guildId)
		.where(
			"id",
			"in",
			rows.map(row => row.id)
		)
		.execute();

	transaction.usedBytes -= bytes;
	await addListed(transaction, -bytes);
}

/**
 * Counts messages no longer listed, by UTC day and reason.
 *
 * @param transaction The server's transaction.
 * @param rows The messages, by the hour they were posted in.
 * @returns A promise that resolves once they're counted.
 */
async function countDropped(
	transaction: GuildTransaction,
	rows: readonly {
		readonly hour: Date;
		readonly reason: DetectionGapReason;
		readonly message_ids: readonly string[];
	}[]
): Promise<void> {
	const days = new Map<string, { day: string; reason: DetectionGapReason; messages: number }>();

	for (const row of rows) {
		const day = utcDay(row.hour);
		const key = `${day}:${row.reason}`;
		const count = days.get(key) ?? { day, reason: row.reason, messages: 0 };

		count.messages += row.message_ids.length;
		days.set(key, count);
	}

	for (const count of days.values()) {
		const row = await transaction.trx
			.insertInto("DetectionSkipDay")
			.values({ guild_id: transaction.guildId, ...count })
			.onConflict(conflict =>
				conflict.columns(["guild_id", "day", "reason"]).doUpdateSet({
					messages: sql<number>`"DetectionSkipDay"."messages" + ${count.messages}`
				})
			)
			.returning("messages")
			.executeTakeFirstOrThrow();

		// A row that holds only these is new.
		if (row.messages === count.messages) transaction.usedBytes += SKIP_DAY_BYTES;
	}
}

/**
 * Changes what a server's lists take in total.
 *
 * @param transaction The server's transaction.
 * @param delta The change, in bytes.
 * @returns A promise that resolves once it's changed.
 */
async function addListed(transaction: GuildTransaction, delta: number): Promise<void> {
	if (!delta) return;

	await transaction.trx
		.insertInto("DetectionSkipTotal")
		.values({ guild_id: transaction.guildId, bytes: Math.max(0, delta) })
		.onConflict(conflict =>
			conflict.column("guild_id").doUpdateSet({
				bytes: sql<number>`greatest(0, "DetectionSkipTotal"."bytes" + ${delta})`
			})
		)
		.execute();
}
