import { createHmac } from "node:crypto";
import { AccountSurface } from "@repaint/config";
import { DB, DetectionProfileSweep, nextId } from "@repaint/database";
import { Kysely, sql } from "kysely";
import { GuildTransaction, json, runForGuild } from "@lib/detection/Transaction.js";
import { DetectionDependencies, DetectionGuildContext } from "@lib/detection/Types.js";

/**
 * Each surface's value, as read. A surface not read is left out; an empty value is one the member
 * has none of.
 */
export type ProfileValues = Partial<Record<AccountSurface, string>>;

/**
 * Each surface's keyed hash. An empty value hashes to "".
 */
export type ProfileHashes = Partial<Record<AccountSurface, string>>;

/**
 * What a member's profile holds, as Discord shows it.
 */
export interface ProfileSource {
	/** Their username. */
	readonly username: string;

	/** Their display name, if any. */
	readonly displayName: string | null;

	/** Their nickname in the server, if any. */
	readonly nickname: string | null;

	/** Their avatar's hash, if any. */
	readonly avatar: string | null;

	/** Their server avatar's hash, if any. */
	readonly serverAvatar: string | null;

	/** Their avatar decoration's asset, if any. */
	readonly userDecoration: string | null;

	/** Their server avatar decoration's asset, if any. */
	readonly serverDecoration: string | null;

	/** Their banner's hash, or null where Discord didn't say. */
	readonly banner: string | null;

	/** Their server banner's hash, if any. */
	readonly serverBanner: string | null;

	/** The server tag they show, if any. */
	readonly tag: {
		readonly isShown: boolean;
		readonly text: string | null;
		readonly badge: string | null;
		readonly guildId: string | null;
	} | null;
}

/**
 * The name surfaces, whose values are kept in name history.
 */
export const NAMED_SURFACES: ReadonlySet<AccountSurface> = new Set([
	"username",
	"display_name",
	"nickname"
]);

/**
 * Reads each surface's value from a profile. A banner Discord didn't say is left out, so it isn't
 * taken as removed.
 *
 * @param source The profile.
 * @returns The values.
 */
export function profileValues(source: ProfileSource): ProfileValues {
	const { tag } = source;

	return {
		username: source.username,
		display_name: source.displayName ?? "",
		nickname: source.nickname ?? "",
		avatar: source.avatar ?? "",
		server_avatar: source.serverAvatar ?? "",
		avatar_decoration: [source.userDecoration, source.serverDecoration]
			.filter(Boolean)
			.join(","),
		...(source.banner !== null && { banner: source.banner }),
		server_banner: source.serverBanner ?? "",
		server_tag:
			tag?.isShown && tag.text
				? `${tag.text}\n${tag.badge ?? ""}\n${tag.guildId ?? ""}`
				: ""
	};
}

/**
 * Reads a custom status's value: its text, with spacing evened, and its emoji.
 *
 * @param state The status's text, if any.
 * @param emoji Its emoji, if any.
 * @returns The value, empty when there's none.
 */
export function statusValue(
	state: string | null,
	emoji: { id: string | null; name: string | null; animated: boolean } | null
): string {
	const text = (state ?? "").replace(/\s+/g, " ").trim();
	const name = emoji?.name ?? "";

	if (!text && !name) return "";

	return [text, name, emoji?.id ?? "", emoji?.animated ? "a" : ""].join("\n");
}

/**
 * Makes keyed hashes of profile values, under the instance's own secret, so a short name can't be
 * guessed from a list. Hashes made under another key count as none.
 */
export class AccountHasher {
	/**
	 * Names the key, without giving it away.
	 */
	public readonly keyId: string;

	/**
	 * The instance's secret.
	 */
	private readonly _key: string;

	/**
	 * @param key The instance's secret.
	 */
	private constructor(key: string) {
		this._key = key;
		this.keyId = createHmac("sha256", key)
			.update("repaint.account.key")
			.digest("hex")
			.slice(0, 16);
	}

	/**
	 * Creates a hasher, where the instance has a key.
	 *
	 * @param key The instance's secret, if any.
	 * @returns The hasher, or null.
	 */
	public static create(key: string | undefined): AccountHasher | null {
		return key ? new AccountHasher(key) : null;
	}

	/**
	 * Hashes a value for a server.
	 *
	 * @param guildId The server.
	 * @param value The value.
	 * @returns The hash.
	 */
	public hash(guildId: string, value: string): string {
		return createHmac("sha256", this._key)
			.update(`${guildId}\0${value}`)
			.digest("base64url")
			.slice(0, 22);
	}
}

/**
 * Hashes the switched-on surfaces of a profile.
 *
 * @param hasher The hasher.
 * @param guildId The server.
 * @param values The profile's values.
 * @param surfaces The surfaces switched on.
 * @returns Their hashes.
 */
export function hashProfile(
	hasher: AccountHasher,
	guildId: string,
	values: ProfileValues,
	surfaces: readonly AccountSurface[]
): ProfileHashes {
	return Object.fromEntries(
		surfaces.flatMap(surface => {
			const value = values[surface];

			return value === undefined
				? []
				: [[surface, value === "" ? "" : hasher.hash(guildId, value)]];
		})
	);
}

/**
 * What changed in a profile.
 */
export interface ProfileChange {
	/** The surfaces whose value changed to another. */
	readonly changed: AccountSurface[];

	/** The hashes to keep. */
	readonly next: ProfileHashes;

	/** Whether anything is new to keep. */
	readonly isNew: boolean;
}

/**
 * Compares a profile's hashes with those kept. A surface seen for the first time is kept but not
 * counted as changed, and one now empty isn't taken as changed, since Discord may leave it out.
 *
 * @param kept The hashes kept.
 * @param now The hashes now.
 * @returns What changed.
 */
export function compareProfile(kept: ProfileHashes, now: ProfileHashes): ProfileChange {
	const changed: AccountSurface[] = [];
	const next: ProfileHashes = { ...kept };
	let isNew = false;

	for (const [surface, hash] of profileEntries(now)) {
		const before = kept[surface];

		if (before === hash || (before !== undefined && hash === "")) continue;

		if (before !== undefined) changed.push(surface);

		next[surface] = hash;
		isNew = true;
	}

	return { changed, next, isNew };
}

/**
 * Lists a profile's hashes with their surfaces.
 *
 * @param hashes The hashes.
 * @returns The entries.
 */
function profileEntries(hashes: ProfileHashes): [AccountSurface, string][] {
	return Object.entries(hashes).flatMap(([surface, hash]) =>
		isSurface(surface) && typeof hash === "string" ? [[surface, hash]] : []
	);
}

/**
 * Checks whether a key is a surface.
 *
 * @param key The key.
 * @returns Whether it is.
 */
function isSurface(key: string): key is AccountSurface {
	return (
		key === "username" ||
		key === "display_name" ||
		key === "nickname" ||
		key === "avatar" ||
		key === "server_avatar" ||
		key === "avatar_decoration" ||
		key === "banner" ||
		key === "server_banner" ||
		key === "server_tag" ||
		key === "custom_status"
	);
}

/**
 * Reads stored hashes, keeping only surfaces' strings.
 *
 * @param stored The stored hashes.
 * @returns The hashes.
 */
export function readHashes(stored: unknown): ProfileHashes {
	if (typeof stored !== "object" || stored === null) return {};

	return Object.fromEntries(
		Object.entries(stored).filter(
			([surface, hash]) => isSurface(surface) && typeof hash === "string"
		)
	);
}

/**
 * The bytes one fingerprint takes before its surfaces.
 */
const FINGERPRINT_BYTES = 112;

/**
 * The bytes each surface of a fingerprint takes.
 */
const SURFACE_BYTES = 40;

/**
 * The bytes one name takes before its text.
 */
const NAME_BYTES = 128;

/**
 * The most names kept for a member and surface.
 */
export const MAX_NAMES = 20;

/**
 * The most withheld values kept for a server.
 */
export const MAX_WITHHELD = 10_000;

/**
 * How many fingerprints lose a surface at a time.
 */
const FORGET_BATCH = 5_000;

/**
 * How long a server's count of fingerprints is held, in milliseconds.
 */
const COUNT_HELD_MS = 60_000;

/**
 * A member's profile hashes.
 */
export interface Fingerprint {
	/** The member. */
	readonly memberId: string;

	/** Their hashes. */
	readonly hashes: ProfileHashes;
}

/**
 * A name a member took.
 */
export interface NewName {
	/** The member. */
	readonly memberId: string;

	/** Which name. */
	readonly surface: AccountSurface;

	/** The name. */
	readonly value: string;

	/** Its keyed hash. */
	readonly valueHash: string;
}

/**
 * Why something wasn't kept: the plan's limit, or full storage.
 */
export type Refusal = "limit" | "storage";

/**
 * Members' fingerprints, the names they took, and the values withheld from being sent again.
 * Fingerprints and names count in detection storage.
 */
export class ProfileStore {
	/**
	 * Each server's count of fingerprints, held a while.
	 */
	private readonly _counts = new Map<string, { count: number; until: number }>();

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
	 * The database.
	 */
	private get _database(): Kysely<DB> {
		return this._dependencies.database;
	}

	/**
	 * Reads a member's fingerprint made under the key.
	 *
	 * @param guildId The server.
	 * @param memberId The member.
	 * @param keyId The key.
	 * @returns The hashes, or null where none was made under it.
	 */
	public async read(
		guildId: string,
		memberId: string,
		keyId: string
	): Promise<ProfileHashes | null> {
		const row = await this._database
			.selectFrom("DetectionProfile")
			.select(["hashes", "key_id"])
			.where("guild_id", "=", guildId)
			.where("member_id", "=", memberId)
			.executeTakeFirst();

		return row?.key_id === keyId ? readHashes(row.hashes) : null;
	}

	/**
	 * Keeps fingerprints, within the plan's limit and detection storage.
	 *
	 * @param context The server's settings and limits.
	 * @param keyId The key.
	 * @param fingerprints The fingerprints.
	 * @param merge Joins a kept fingerprint with a given one.
	 * @returns Why some weren't kept, or null.
	 */
	public write(
		context: DetectionGuildContext,
		keyId: string,
		fingerprints: readonly Fingerprint[],
		merge: (kept: ProfileHashes, given: ProfileHashes) => ProfileHashes = (_, given) => given
	): Promise<Refusal | null> {
		return runForGuild(this._dependencies, context.guildId, transaction =>
			this._write(transaction, context, keyId, fingerprints, merge)
		);
	}

	/**
	 * Keeps a member's fingerprint and their new names. An update keeps the status already kept,
	 * since a member update doesn't carry one.
	 *
	 * @param context The server's settings and limits.
	 * @param keyId The key.
	 * @param fingerprint The fingerprint, if any.
	 * @param names The new names.
	 * @param isJoin Whether the member just joined.
	 * @returns Why something wasn't kept, or null.
	 */
	public keep(
		context: DetectionGuildContext,
		keyId: string,
		fingerprint: Fingerprint | null,
		names: readonly NewName[],
		isJoin = false
	): Promise<Refusal | null> {
		return runForGuild(this._dependencies, context.guildId, async transaction => {
			let refusal = fingerprint
				? await this._write(
						transaction,
						context,
						keyId,
						[fingerprint],
						(kept, given) =>
							isJoin || kept.custom_status === undefined
								? given
								: { ...given, custom_status: kept.custom_status }
					)
				: null;

			for (const name of names)
				if (!(await this._addName(transaction, context, name))) refusal ??= "storage";

			return refusal;
		});
	}

	/**
	 * Keeps a member's status hash, leaving the rest of their fingerprint.
	 *
	 * @param context The server's settings and limits.
	 * @param keyId The key.
	 * @param memberId The member.
	 * @param hash The status's hash.
	 * @returns Why it wasn't kept, or null.
	 */
	public keepStatus(
		context: DetectionGuildContext,
		keyId: string,
		memberId: string,
		hash: string
	): Promise<Refusal | null> {
		return this.write(
			context,
			keyId,
			[{ memberId, hashes: { custom_status: hash } }],
			(kept, given) => ({ ...kept, ...given })
		);
	}

	/**
	 * Deletes a member's fingerprint, as when they leave.
	 *
	 * @param guildId The server.
	 * @param memberId The member.
	 * @returns A promise that resolves once it's deleted.
	 */
	public remove(guildId: string, memberId: string): Promise<void> {
		return runForGuild(this._dependencies, guildId, async transaction => {
			const rows = await transaction.trx
				.deleteFrom("DetectionProfile")
				.where("guild_id", "=", guildId)
				.where("member_id", "=", memberId)
				.returning("size")
				.execute();

			transaction.usedBytes -= rows.reduce((total, row) => total + row.size, 0);

			// Lowered rather than dropped, so a busy server isn't counted again each time someone leaves.
			const held = this._counts.get(guildId);
			if (rows.length && held) held.count = Math.max(0, held.count - rows.length);
		});
	}

	/**
	 * Deletes a batch of a server's fingerprints, and its sweep once none are left.
	 *
	 * @param guildId The server.
	 * @param limit The most deleted.
	 * @returns Whether more are left.
	 */
	public clear(guildId: string, limit: number): Promise<boolean> {
		return runForGuild(this._dependencies, guildId, async transaction => {
			const rows = await transaction.trx
				.deleteFrom("DetectionProfile")
				.where("guild_id", "=", guildId)
				.where("member_id", "in", eb =>
					eb
						.selectFrom("DetectionProfile")
						.select("member_id")
						.where("guild_id", "=", guildId)
						.limit(limit)
				)
				.returning("size")
				.execute();

			transaction.usedBytes -= rows.reduce((total, row) => total + row.size, 0);
			this._counts.delete(guildId);

			if (rows.length === limit) return true;

			await transaction.trx
				.deleteFrom("DetectionProfileSweep")
				.where("guild_id", "=", guildId)
				.execute();

			return false;
		});
	}

	/**
	 * Drops surfaces switched off from every fingerprint of a server.
	 *
	 * @param guildId The server.
	 * @param surfaces The surfaces.
	 * @returns A promise that resolves once they're dropped.
	 */
	public async forgetSurfaces(guildId: string, surfaces: readonly string[]): Promise<void> {
		for (const surface of surfaces) {
			let changed = FORGET_BATCH;

			while (changed === FORGET_BATCH)
				changed = await runForGuild(this._dependencies, guildId, transaction =>
					forgetSurface(transaction, surface)
				);
		}
	}

	/**
	 * Reads servers' sweeps.
	 *
	 * @param guildIds The servers.
	 * @returns Their sweeps.
	 */
	public sweeps(guildIds: readonly string[]): Promise<DetectionProfileSweep[]> {
		if (!guildIds.length) return Promise.resolve([]);

		return this._database
			.selectFrom("DetectionProfileSweep")
			.selectAll()
			.where("guild_id", "in", [...guildIds])
			.execute();
	}

	/**
	 * Saves a server's sweep.
	 *
	 * @param sweep The sweep.
	 * @returns A promise that resolves once it's saved.
	 */
	public async saveSweep(sweep: DetectionProfileSweep): Promise<void> {
		await this._database
			.insertInto("DetectionProfileSweep")
			.values(sweep)
			.onConflict(conflict =>
				conflict.column("guild_id").doUpdateSet({
					key_id: sweep.key_id,
					taken: sweep.taken,
					reading: sweep.reading,
					cursor: sweep.cursor,
					started_at: sweep.started_at,
					finished_at: sweep.finished_at
				})
			)
			.execute();
	}

	/**
	 * Keeps a name a member took.
	 *
	 * @param context The server's settings and limits.
	 * @param name The name.
	 * @returns Whether there was room for it.
	 */
	public addName(context: DetectionGuildContext, name: NewName): Promise<boolean> {
		return runForGuild(this._dependencies, context.guildId, transaction =>
			this._addName(transaction, context, name)
		);
	}

	/**
	 * Finds which values a server withheld.
	 *
	 * @param guildId The server.
	 * @param hashes The values' hashes.
	 * @returns Those withheld.
	 */
	public async withheld(
		guildId: string,
		hashes: readonly string[]
	): Promise<ReadonlySet<string>> {
		if (!hashes.length) return new Set();

		const rows = await this._database
			.selectFrom("DetectionWithheldValue")
			.select("value_hash")
			.where("guild_id", "=", guildId)
			.where("value_hash", "in", [...hashes])
			.execute();

		return new Set(rows.map(row => row.value_hash));
	}

	/**
	 * Keeps values as withheld, the newest of a server's, and deletes them from name history.
	 *
	 * @param guildId The server.
	 * @param hashes The values' hashes.
	 * @returns A promise that resolves once they're kept.
	 */
	public withhold(guildId: string, hashes: readonly string[]): Promise<void> {
		if (!hashes.length) return Promise.resolve();

		return runForGuild(this._dependencies, guildId, async transaction => {
			await transaction.trx
				.insertInto("DetectionWithheldValue")
				.values(
					[...new Set(hashes)].map(valueHash => ({
						guild_id: guildId,
						value_hash: valueHash,
						created_at: transaction.now
					}))
				)
				.onConflict(conflict =>
					conflict
						.columns(["guild_id", "value_hash"])
						.doUpdateSet({ created_at: transaction.now })
				)
				.execute();
			await transaction.trx
				.deleteFrom("DetectionWithheldValue")
				.where("guild_id", "=", guildId)
				.where("value_hash", "in", eb =>
					eb
						.selectFrom("DetectionWithheldValue")
						.select("value_hash")
						.where("guild_id", "=", guildId)
						.orderBy("created_at", "desc")
						.orderBy("value_hash")
						.offset(MAX_WITHHELD)
				)
				.execute();

			const names = await transaction.trx
				.deleteFrom("DetectionName")
				.where("guild_id", "=", guildId)
				.where("value_hash", "in", [...hashes])
				.returning("size")
				.execute();

			transaction.usedBytes -= names.reduce((total, row) => total + row.size, 0);
		});
	}

	/**
	 * Keeps fingerprints in a transaction.
	 *
	 * @param transaction The server's transaction.
	 * @param context The server's settings and limits.
	 * @param keyId The key.
	 * @param fingerprints The fingerprints.
	 * @param merge Joins a kept fingerprint with a given one.
	 * @returns Why some weren't kept, or null.
	 */
	private async _write(
		transaction: GuildTransaction,
		context: DetectionGuildContext,
		keyId: string,
		fingerprints: readonly Fingerprint[],
		merge: (kept: ProfileHashes, given: ProfileHashes) => ProfileHashes
	): Promise<Refusal | null> {
		const { guildId } = context;

		if (!fingerprints.length) return null;

		const known = new Map(
			(
				await transaction.trx
					.selectFrom("DetectionProfile")
					.select(["member_id", "key_id", "hashes", "size"])
					.where("guild_id", "=", guildId)
					.where(
						"member_id",
						"in",
						fingerprints.map(fingerprint => fingerprint.memberId)
					)
					.execute()
			).map(row => [row.member_id, row])
		);
		let count = await this._count(transaction);
		let refusal: Refusal | null = null;
		const rows = [];

		for (const { memberId, hashes } of fingerprints) {
			const row = known.get(memberId);
			const next = row?.key_id === keyId ? merge(readHashes(row.hashes), hashes) : hashes;
			const size = FINGERPRINT_BYTES + Object.keys(next).length * SURFACE_BYTES;
			const added = size - (row?.size ?? 0);

			if (!row && count >= context.limit("account_fingerprints")) {
				refusal = "limit";
				continue;
			}

			if (
				added > 0 &&
				transaction.usedBytes + added > context.limit("detection_storage_bytes")
			) {
				refusal = "storage";
				continue;
			}

			rows.push({
				guild_id: guildId,
				member_id: memberId,
				key_id: keyId,
				hashes: json(next),
				updated_at: transaction.now,
				size
			});
			transaction.usedBytes += added;

			if (!row) count += 1;
		}

		this._counts.set(guildId, {
			count,
			until: this._counts.get(guildId)?.until ?? transaction.now.getTime() + COUNT_HELD_MS
		});

		if (!rows.length) return refusal;

		await transaction.trx
			.insertInto("DetectionProfile")
			.values(rows)
			.onConflict(conflict =>
				conflict.columns(["guild_id", "member_id"]).doUpdateSet(eb => ({
					key_id: eb.ref("excluded.key_id"),
					hashes: eb.ref("excluded.hashes"),
					updated_at: eb.ref("excluded.updated_at"),
					size: eb.ref("excluded.size")
				}))
			)
			.execute();
		// A server that keeps any is known to, so they're cleared with its switches.
		await transaction.trx
			.insertInto("DetectionProfileSweep")
			.values({
				guild_id: guildId,
				key_id: keyId,
				taken: [],
				reading: [],
				cursor: "0",
				started_at: transaction.now,
				finished_at: null
			})
			.onConflict(conflict => conflict.column("guild_id").doNothing())
			.execute();

		return refusal;
	}

	/**
	 * Keeps a name in a transaction, unless it was withheld or is the member's newest already.
	 * Past the most kept, the oldest go.
	 *
	 * @param transaction The server's transaction.
	 * @param context The server's settings and limits.
	 * @param name The name.
	 * @returns Whether there was room for it.
	 */
	private async _addName(
		transaction: GuildTransaction,
		context: DetectionGuildContext,
		name: NewName
	): Promise<boolean> {
		const { guildId } = context;
		const withheld = await transaction.trx
			.selectFrom("DetectionWithheldValue")
			.select("value_hash")
			.where("guild_id", "=", guildId)
			.where("value_hash", "=", name.valueHash)
			.executeTakeFirst();

		if (withheld) return true;

		const kept = await transaction.trx
			.selectFrom("DetectionName")
			.select(["id", "value_hash", "size"])
			.where("guild_id", "=", guildId)
			.where("member_id", "=", name.memberId)
			.where("surface", "=", name.surface)
			.orderBy("first_seen_at", "desc")
			.orderBy("id", "desc")
			.execute();

		if (kept[0]?.value_hash === name.valueHash) return true;

		const size = NAME_BYTES + Buffer.byteLength(name.value);

		if (transaction.usedBytes + size > context.limit("detection_storage_bytes")) return false;

		await transaction.trx
			.insertInto("DetectionName")
			.values({
				guild_id: guildId,
				id: await nextId(transaction.trx, guildId, "DetectionName"),
				member_id: name.memberId,
				surface: name.surface,
				value: name.value,
				value_hash: name.valueHash,
				first_seen_at: transaction.now,
				size
			})
			.execute();
		transaction.usedBytes += size;

		const extra = kept.slice(MAX_NAMES - 1);

		if (extra.length) {
			await transaction.trx
				.deleteFrom("DetectionName")
				.where("guild_id", "=", guildId)
				.where(
					"id",
					"in",
					extra.map(row => row.id)
				)
				.execute();
			transaction.usedBytes -= extra.reduce((total, row) => total + row.size, 0);
		}

		return true;
	}

	/**
	 * Counts a server's fingerprints, held a minute.
	 *
	 * @param transaction The server's transaction.
	 * @returns How many.
	 */
	private async _count(transaction: GuildTransaction): Promise<number> {
		const now = transaction.now.getTime();
		const held = this._counts.get(transaction.guildId);

		if (held && held.until > now) return held.count;

		const row = await transaction.trx
			.selectFrom("DetectionProfile")
			.select(sql<string>`count(*)`.as("count"))
			.where("guild_id", "=", transaction.guildId)
			.executeTakeFirstOrThrow();
		const count = Number(row.count);

		this._counts.set(transaction.guildId, { count, until: now + COUNT_HELD_MS });

		return count;
	}
}

/**
 * Drops a surface from a batch of a server's fingerprints.
 *
 * @param transaction The server's transaction.
 * @param surface The surface.
 * @returns How many were changed.
 */
async function forgetSurface(transaction: GuildTransaction, surface: string): Promise<number> {
	const { guildId } = transaction;
	const rows = await transaction.trx
		.updateTable("DetectionProfile")
		.set({
			hashes: sql`"hashes" - ${surface}::text`,
			size: sql<number>`"size" - ${SURFACE_BYTES}`
		})
		.where("guild_id", "=", guildId)
		.where("member_id", "in", eb =>
			eb
				.selectFrom("DetectionProfile")
				.select("member_id")
				.where("guild_id", "=", guildId)
				.where(sql<boolean>`jsonb_exists("hashes", ${surface})`)
				.limit(FORGET_BATCH)
		)
		.returning("member_id")
		.execute();

	transaction.usedBytes -= rows.length * SURFACE_BYTES;

	return rows.length;
}

/**
 * Deletes a batch of a server's names seen before a time.
 *
 * @param transaction The server's transaction.
 * @param seenBefore The time.
 * @param limit The most deleted.
 * @returns How many were deleted.
 */
export async function expireNames(
	transaction: GuildTransaction,
	seenBefore: Date,
	limit: number
): Promise<number> {
	const rows = await transaction.trx
		.deleteFrom("DetectionName")
		.where("guild_id", "=", transaction.guildId)
		.where("id", "in", eb =>
			eb
				.selectFrom("DetectionName")
				.select("id")
				.where("guild_id", "=", transaction.guildId)
				.where("first_seen_at", "<", seenBefore)
				.orderBy("first_seen_at")
				.limit(limit)
		)
		.returning("size")
		.execute();

	transaction.usedBytes -= rows.reduce((total, row) => total + row.size, 0);

	return rows.length;
}
