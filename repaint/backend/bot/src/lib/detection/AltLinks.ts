import { DetectionAccountLink, DetectionDepartureKind, nextId } from "@repaint/database";
import { BannedName, RecentExit, jsonBytes, prepareName } from "@repaint/config";
import { runForGuild, GuildTransaction } from "@lib/detection/Transaction.js";
import { DetectionDependencies, DetectionGuildContext } from "@lib/detection/Types.js";

/**
 * The bytes one link takes in detection storage.
 */
const LINK_BYTES = 384;

/**
 * The most links listed for one account.
 */
export const MAX_ACCOUNT_LINKS = 25;

/**
 * Two accounts an alt pattern linked, and where.
 */
export interface NewLink {
	/** The two accounts. */
	readonly accounts: readonly [string, string];

	/** The pattern's ID. */
	readonly patternId: string;

	/** The pattern's name. */
	readonly patternName: string;

	/** The channel of the message that named them. */
	readonly channelId: string;

	/** That message. */
	readonly messageId: string;
}

/**
 * How keeping a link went: kept, already kept, past the plan's limit, or with storage full.
 */
export type LinkOutcome = "linked" | "known" | "limit" | "storage";

/**
 * The accounts each server's alt patterns linked. A link holds no text, and counts in detection
 * storage until a moderator removes it.
 */
export class AltLinkStore {
	/**
	 * What detection works with.
	 */
	private readonly _dependencies: DetectionDependencies;

	/**
	 * @param dependencies What detection works with.
	 */
	public constructor(dependencies: DetectionDependencies) {
		this._dependencies = dependencies;
	}

	/**
	 * Keeps two accounts as linked, once per pair.
	 *
	 * @param context The server's settings and limits.
	 * @param link The link.
	 * @returns How it went.
	 */
	public add(context: DetectionGuildContext, link: NewLink): Promise<LinkOutcome> {
		const [one, other] = link.accounts;
		const [first, second] = one < other ? [one, other] : [other, one];

		return runForGuild(this._dependencies, context.guildId, async transaction => {
			const known = await transaction.trx
				.selectFrom("DetectionAccountLink")
				.select("id")
				.where("guild_id", "=", context.guildId)
				.where("first_id", "=", first)
				.where("second_id", "=", second)
				.executeTakeFirst();

			if (known) return "known";

			const { count } = await transaction.trx
				.selectFrom("DetectionAccountLink")
				.select(eb => eb.fn.countAll<string>().as("count"))
				.where("guild_id", "=", context.guildId)
				.executeTakeFirstOrThrow();

			if (Number(count) >= context.limit("account_links")) return "limit";
			if (transaction.usedBytes + LINK_BYTES > context.limit("detection_storage_bytes"))
				return "storage";

			await transaction.trx
				.insertInto("DetectionAccountLink")
				.values({
					guild_id: context.guildId,
					id: await nextId(transaction.trx, context.guildId, "DetectionAccountLink"),
					first_id: first,
					second_id: second,
					pattern_id: link.patternId,
					pattern_name: link.patternName,
					channel_id: link.channelId,
					message_id: link.messageId,
					created_at: transaction.now,
					size: LINK_BYTES
				})
				.execute();
			transaction.usedBytes += LINK_BYTES;

			return "linked";
		});
	}

	/**
	 * Lists an account's links, the newest first.
	 *
	 * @param guildId The server.
	 * @param accountId The account.
	 * @returns The links.
	 */
	public of(guildId: string, accountId: string): Promise<DetectionAccountLink[]> {
		return this._dependencies.database
			.selectFrom("DetectionAccountLink")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where(eb =>
				eb.or([eb("first_id", "=", accountId), eb("second_id", "=", accountId)])
			)
			.orderBy("created_at", "desc")
			.orderBy("id", "desc")
			.limit(MAX_ACCOUNT_LINKS)
			.execute();
	}

	/**
	 * Finds one link.
	 *
	 * @param guildId The server.
	 * @param linkId The link.
	 * @returns The link, or undefined.
	 */
	public find(guildId: string, linkId: number): Promise<DetectionAccountLink | undefined> {
		return this._dependencies.database
			.selectFrom("DetectionAccountLink")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("id", "=", linkId)
			.executeTakeFirst();
	}

	/**
	 * Counts a server's links.
	 *
	 * @param guildId The server.
	 * @returns How many.
	 */
	public async count(guildId: string): Promise<number> {
		const row = await this._dependencies.database
			.selectFrom("DetectionAccountLink")
			.select(eb => eb.fn.countAll<string>().as("count"))
			.where("guild_id", "=", guildId)
			.executeTakeFirstOrThrow();

		return Number(row.count);
	}

	/**
	 * Removes one link, or every link one pattern made.
	 *
	 * @param guildId The server.
	 * @param which The link or the pattern.
	 * @returns How many were removed.
	 */
	public remove(
		guildId: string,
		which: { readonly linkId: number } | { readonly patternId: string }
	): Promise<number> {
		return runForGuild(this._dependencies, guildId, async transaction => {
			const rows = await transaction.trx
				.deleteFrom("DetectionAccountLink")
				.where("guild_id", "=", guildId)
				.where(
					"linkId" in which ? "id" : "pattern_id",
					"=",
					"linkId" in which ? which.linkId : which.patternId
				)
				.returning("size")
				.execute();

			transaction.usedBytes -= rows.reduce((total, row) => total + row.size, 0);

			return rows.length;
		});
	}
}

/**
 * Names the other account of a link.
 *
 * @param link The link.
 * @param accountId One of its accounts.
 * @returns The other.
 */
export function otherAccount(link: DetectionAccountLink, accountId: string): string {
	return link.first_id === accountId ? link.second_id : link.first_id;
}

/**
 * The bytes one row takes before its names.
 */
const ROW_BYTES = 256;

/**
 * The most bans whose names a joiner's are compared with, the newest first.
 */
export const MAX_COMPARED_BANS = 500;

/**
 * The bytes an avatar fingerprint adds to a row.
 */
const PRINT_BYTES = 16;

/**
 * A day, in milliseconds.
 */
const DAY_MS = 86_400_000;

/**
 * What's kept of bans, lifted bans, and kicks for Risk Analysis: a banned account's names while
 * the server compares joiners' with them, and when someone left while it tells of quick returns.
 * Rows count in detection storage, and only the checks that need them keep them.
 */
export class DepartureStore {
	/**
	 * What detection works with.
	 */
	private readonly _dependencies: DetectionDependencies;

	/**
	 * @param dependencies What detection works with.
	 */
	public constructor(dependencies: DetectionDependencies) {
		this._dependencies = dependencies;
	}

	/**
	 * Keeps a banned account's avatar fingerprint beside its names, where storage has room and the
	 * avatar is still the one kept.
	 *
	 * @param context The server's settings and limits.
	 * @param ban The account, its avatar, and the fingerprint.
	 * @returns A promise that resolves once it's kept.
	 */
	public async printed(
		context: DetectionGuildContext,
		ban: { readonly userId: string; readonly avatar: string; readonly print: string }
	): Promise<void> {
		await runForGuild(this._dependencies, context.guildId, async transaction => {
			if (transaction.usedBytes + PRINT_BYTES > context.limit("detection_storage_bytes"))
				return;

			const rows = await transaction.trx
				.updateTable("DetectionDeparture")
				.set(eb => ({ avatar_print: ban.print, size: eb("size", "+", PRINT_BYTES) }))
				.where("guild_id", "=", context.guildId)
				.where("user_id", "=", ban.userId)
				.where("kind", "=", DetectionDepartureKind.Banned)
				.where("avatar", "=", ban.avatar)
				.where("avatar_print", "is", null)
				.returning("user_id")
				.execute();

			transaction.usedBytes += rows.length * PRINT_BYTES;
		});
	}

	/**
	 * Keeps a banned account's names, where the server compares them.
	 *
	 * @param context The server's settings and limits.
	 * @param ban The account, its names, and its avatar.
	 * @returns A promise that resolves once it's kept.
	 */
	public async banned(
		context: DetectionGuildContext,
		ban: {
			readonly userId: string;
			readonly names: readonly string[];
			readonly avatar: string | null;
		}
	): Promise<void> {
		const check = context.config.risk_analysis.banned_name;

		await runForGuild(this._dependencies, context.guildId, async transaction => {
			// Someone banned again hasn't been let back.
			await this._delete(transaction, ban.userId, [
				DetectionDepartureKind.Unbanned,
				DetectionDepartureKind.Banned
			]);

			if (check.enabled)
				await this._insert(transaction, context, {
					userId: ban.userId,
					kind: DetectionDepartureKind.Banned,
					names: [...new Set(ban.names.filter(Boolean))],
					avatar: ban.avatar,
					days: check.banned_within_days
				});
		});
	}

	/**
	 * Notes a lifted ban, where the server tells of quick returns.
	 *
	 * @param context The server's settings and limits.
	 * @param userId The account.
	 * @returns A promise that resolves once it's noted.
	 */
	public async unbanned(context: DetectionGuildContext, userId: string): Promise<void> {
		await runForGuild(this._dependencies, context.guildId, async transaction => {
			await this._delete(transaction, userId, [
				DetectionDepartureKind.Banned,
				DetectionDepartureKind.Unbanned
			]);
			await this._exit(transaction, context, userId, DetectionDepartureKind.Unbanned);
		});
	}

	/**
	 * Notes a kick, where the server tells of quick returns.
	 *
	 * @param context The server's settings and limits.
	 * @param userId The member.
	 * @returns A promise that resolves once it's noted.
	 */
	public async kicked(context: DetectionGuildContext, userId: string): Promise<void> {
		if (!context.config.risk_analysis.quick_return.enabled) return;

		await runForGuild(this._dependencies, context.guildId, async transaction => {
			await this._delete(transaction, userId, [DetectionDepartureKind.Kicked]);
			await this._exit(transaction, context, userId, DetectionDepartureKind.Kicked);
		});
	}

	/**
	 * Finds how someone last left a server, while it's still kept.
	 *
	 * @param guildId The server.
	 * @param userId The account.
	 * @returns The kick or lifted ban, or null.
	 */
	public async lastExit(guildId: string, userId: string): Promise<RecentExit | null> {
		const row = await this._dependencies.database
			.selectFrom("DetectionDeparture")
			.select(["kind", "at"])
			.where("guild_id", "=", guildId)
			.where("user_id", "=", userId)
			.where("kind", "in", [
				DetectionDepartureKind.Kicked,
				DetectionDepartureKind.Unbanned
			])
			.where("expires_at", ">", this._dependencies.now())
			.orderBy("at", "desc")
			.limit(1)
			.executeTakeFirst();

		return row
			? {
					kind: row.kind === DetectionDepartureKind.Kicked ? "kick" : "unban",
					at: row.at.getTime()
				}
			: null;
	}

	/**
	 * Reads the names of a server's recent bans, ready to compare.
	 *
	 * @param guildId The server.
	 * @returns The newest bans' names.
	 */
	public async bannedNames(guildId: string): Promise<BannedName[]> {
		const rows = await this._dependencies.database
			.selectFrom("DetectionDeparture")
			.select(["user_id", "names", "avatar", "avatar_print"])
			.where("guild_id", "=", guildId)
			.where("kind", "=", DetectionDepartureKind.Banned)
			.where("expires_at", ">", this._dependencies.now())
			.orderBy("at", "desc")
			.limit(MAX_COMPARED_BANS)
			.execute();

		return rows.map(row => ({
			userId: row.user_id,
			names: row.names.map(prepareName),
			avatar: row.avatar,
			print: row.avatar_print
		}));
	}

	/**
	 * Lists the servers with anything kept.
	 *
	 * @returns Their IDs.
	 */
	public async guilds(): Promise<string[]> {
		const rows = await this._dependencies.database
			.selectFrom("DetectionDeparture")
			.select("guild_id")
			.distinct()
			.execute();

		return rows.map(row => row.guild_id);
	}

	/**
	 * Deletes what's past its time, or kept for a check now switched off.
	 *
	 * @param context The server's settings and limits.
	 * @returns How many rows were deleted.
	 */
	public sweep(context: DetectionGuildContext): Promise<number> {
		const { banned_name: bannedName, quick_return: quickReturn } =
			context.config.risk_analysis;
		const off = [
			...(bannedName.enabled ? [] : [DetectionDepartureKind.Banned]),
			...(quickReturn.enabled
				? []
				: [DetectionDepartureKind.Kicked, DetectionDepartureKind.Unbanned])
		];

		return runForGuild(this._dependencies, context.guildId, async transaction => {
			const rows = await transaction.trx
				.deleteFrom("DetectionDeparture")
				.where("guild_id", "=", context.guildId)
				.where(eb =>
					eb.or([
						eb("expires_at", "<=", transaction.now),
						...(off.length ? [eb("kind", "in", off)] : [])
					])
				)
				.returning("size")
				.execute();

			transaction.usedBytes -= rows.reduce((total, row) => total + row.size, 0);

			return rows.length;
		});
	}

	/**
	 * Notes how someone left, where the server tells of quick returns.
	 *
	 * @param transaction The server's transaction.
	 * @param context The server's settings and limits.
	 * @param userId The account.
	 * @param kind How they left.
	 * @returns A promise that resolves once it's noted.
	 */
	private async _exit(
		transaction: GuildTransaction,
		context: DetectionGuildContext,
		userId: string,
		kind: DetectionDepartureKind
	): Promise<void> {
		const check = context.config.risk_analysis.quick_return;

		if (check.enabled)
			await this._insert(transaction, context, {
				userId,
				kind,
				names: [],
				avatar: null,
				days: check.within_days
			});
	}

	/**
	 * Keeps a row, unless detection storage is full, which keeps nothing new, as with signals.
	 *
	 * @param transaction The server's transaction.
	 * @param context The server's settings and limits.
	 * @param row What to keep, and for how many days.
	 * @returns A promise that resolves once it's kept or passed over.
	 */
	private async _insert(
		transaction: GuildTransaction,
		context: DetectionGuildContext,
		row: {
			readonly userId: string;
			readonly kind: DetectionDepartureKind;
			readonly names: string[];
			readonly avatar: string | null;
			readonly days: number;
		}
	): Promise<void> {
		const size = ROW_BYTES + jsonBytes(row.names);

		if (transaction.usedBytes + size > context.limit("detection_storage_bytes")) return;

		await transaction.trx
			.insertInto("DetectionDeparture")
			.values({
				guild_id: transaction.guildId,
				user_id: row.userId,
				kind: row.kind,
				names: row.names,
				avatar: row.avatar,
				at: transaction.now,
				expires_at: new Date(transaction.now.getTime() + row.days * DAY_MS),
				size
			})
			.execute();

		transaction.usedBytes += size;
	}

	/**
	 * Deletes what's kept about an account.
	 *
	 * @param transaction The server's transaction.
	 * @param userId The account.
	 * @param kinds Which rows.
	 * @returns A promise that resolves once they're deleted.
	 */
	private async _delete(
		transaction: GuildTransaction,
		userId: string,
		kinds: DetectionDepartureKind[]
	): Promise<void> {
		const rows = await transaction.trx
			.deleteFrom("DetectionDeparture")
			.where("guild_id", "=", transaction.guildId)
			.where("user_id", "=", userId)
			.where("kind", "in", kinds)
			.returning("size")
			.execute();

		transaction.usedBytes -= rows.reduce((total, row) => total + row.size, 0);
	}
}
