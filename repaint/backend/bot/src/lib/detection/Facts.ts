import { MemberFacts, SignalFacts, SignalInput } from "@repaint/config";
import { DB, DetectionSubjectType } from "@repaint/database";
import { Kysely } from "kysely";

/**
 * Discord's type of a category channel.
 */
const CATEGORY_TYPE = 4;

/**
 * The values about a member that need them looked up.
 */
const MEMBER_READS = ["member.is_member", "member.joined_hours", "member.roles"];

/**
 * A channel as the bot's cache holds it, for finding its category.
 */
export interface CachedChannel {
	/** Its Discord type. */
	readonly type: number;

	/** The channel it's under, or null. */
	readonly parentId: string | null;
}

/**
 * Where facts are read from.
 */
export interface FactSources {
	/** The database. */
	readonly database: Kysely<DB>;

	/**
	 * Reads the clock.
	 *
	 * @returns The current time.
	 */
	now(): Date;

	/**
	 * Gets a member as Discord has them.
	 *
	 * @param guildId The server.
	 * @param userId The user.
	 * @returns When they joined and their roles, null when they aren't in the server, or undefined
	 * when they weren't looked up.
	 */
	member(
		guildId: string,
		userId: string
	): Promise<
		| { readonly joinedAt: number | null; readonly roleIds: readonly string[] }
		| null
		| undefined
	>;

	/**
	 * Gets the category above a channel.
	 *
	 * @param channelId The channel.
	 * @returns Its ID, null where there's none, or undefined where it's unknown.
	 */
	categoryOf(channelId: string): string | null | undefined;

	/**
	 * Hears of a failed lookup.
	 *
	 * @param error What went wrong.
	 * @param guildId The server.
	 */
	onError(error: unknown, guildId: string): void;
}

/**
 * Gets the category above a channel from the bot's cache. A thread is under its channel, which
 * may be under a category.
 *
 * @param channelId The channel.
 * @param peek Reads a cached channel.
 * @returns The category's ID, null where there's none, or undefined where the cache can't say.
 */
export function categoryOf(
	channelId: string,
	peek: (id: string) => CachedChannel | undefined
): string | null | undefined {
	let channel = peek(channelId);

	for (let step = 0; channel && step < 3; step++) {
		if (!channel.parentId) return null;

		const parentId = channel.parentId;

		channel = peek(parentId);

		if (channel?.type === CATEGORY_TYPE) return parentId;
	}

	return undefined;
}

/**
 * Counts each member's infractions that haven't expired.
 *
 * @param database The database.
 * @param guildId The server.
 * @param memberIds The members.
 * @param now The current time.
 * @returns Each member's count.
 */
export async function countActiveInfractions(
	database: Kysely<DB>,
	guildId: string,
	memberIds: readonly string[],
	now: Date
): Promise<ReadonlyMap<string, number>> {
	if (!memberIds.length) return new Map();

	const rows = await database
		.selectFrom("Infraction")
		.select(eb => ["target_id", eb.fn.countAll<string>().as("count")])
		.where("guild_id", "=", guildId)
		.where("target_id", "in", [...memberIds])
		.where(eb => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now)]))
		.groupBy("target_id")
		.execute();
	const counts = new Map(rows.map(row => [row.target_id, Number(row.count)]));

	return new Map(memberIds.map(id => [id, counts.get(id) ?? 0]));
}

/**
 * Gathers what the server's flows read about the members and channels of signals about to be
 * submitted, before anything is locked, so evaluating a flow never asks Discord. Only what some
 * condition reads is gathered, and what can't be read is left unknown.
 *
 * @param sources Where to read them.
 * @param guildId The server.
 * @param signals The signals.
 * @param reads Every variable the server's flows read.
 * @returns Each signal's facts, in order, or undefined where nothing is read about it.
 */
export async function gatherSignalFacts(
	sources: FactSources,
	guildId: string,
	signals: readonly SignalInput[],
	reads: ReadonlySet<string>
): Promise<(SignalFacts | undefined)[]> {
	const isMemberRead = MEMBER_READS.some(name => reads.has(name));
	const isCounted = reads.has("member.active_infractions");
	const ids = [
		...new Set(
			signals.flatMap(signal => {
				const id = memberOf(signal);

				return id && /^\d{17,20}$/.test(id) ? [id] : [];
			})
		)
	];
	const members = new Map<string, Omit<MemberFacts, "activeInfractions">>();

	if (isMemberRead)
		await Promise.all(
			ids.map(async id => {
				try {
					const member = await sources.member(guildId, id);

					// Left unknown, as one that couldn't be read.
					if (member === undefined) return;

					members.set(id, {
						isMember: member !== null,
						joinedAt: member?.joinedAt ?? null,
						roleIds: member ? [...member.roleIds] : []
					});
				} catch (error) {
					// Left unknown.
					sources.onError(error, guildId);
				}
			})
		);

	const counts = isCounted
		? await countActiveInfractions(sources.database, guildId, ids, sources.now())
		: null;

	return signals.map(signal => {
		const id = memberOf(signal);
		const looked = id ? members.get(id) : undefined;
		const count = id ? counts?.get(id) : undefined;
		const categoryId =
			reads.has("signal.category_id") && signal.channelId
				? sources.categoryOf(signal.channelId)
				: undefined;
		const member: MemberFacts | undefined =
			looked || count !== undefined
				? {
						isMember: looked?.isMember ?? null,
						joinedAt: looked?.joinedAt ?? null,
						roleIds: looked?.roleIds ?? null,
						activeInfractions: count ?? null
					}
				: undefined;

		if (!member && categoryId === undefined) return undefined;

		return {
			...(member ? { member } : {}),
			...(categoryId === undefined ? {} : { categoryId })
		};
	});
}

/**
 * Finds the member a signal is about or belongs to.
 *
 * @param signal The signal.
 * @returns The member's ID, or null.
 */
function memberOf(signal: SignalInput): string | null {
	return signal.subject.type === DetectionSubjectType.Member
		? signal.subject.id
		: (signal.memberId ?? null);
}
