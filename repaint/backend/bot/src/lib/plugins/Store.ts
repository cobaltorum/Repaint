import {
	createCipheriv,
	createDecipheriv,
	randomBytes,
	createHash,
	timingSafeEqual
} from "node:crypto";
import {
	PluginKindDeclaration,
	PluginKindDeclarationSchema,
	PluginManifest,
	SignalKindDefinition,
	DetectionConfig,
	activePluginApps
} from "@repaint/config";
import { DB, PluginKey } from "@repaint/database";
import { formatPluginKey, parsePluginKey } from "@repaint/plugins";
import { Kysely, Transaction, sql } from "kysely";
import { DashboardAuditAction, DashboardPluginHealth } from "@repaint/dashboard-contracts";
import { json } from "@lib/detection/Transaction.js";

/**
 * The form sealed secrets are written in.
 */
const VERSION = "v1";

/**
 * Reads the instance's key for webhook secrets.
 *
 * @param encoded The key, 32 bytes in base64.
 * @returns The key, or null where there's none or it's the wrong size.
 */
export function readSecretKey(encoded: string | undefined): Buffer | null {
	const key = encoded ? Buffer.from(encoded, "base64") : null;

	return key?.length === 32 ? key : null;
}

/**
 * Makes a webhook's signing secret.
 *
 * @returns The secret.
 */
export function newSigningSecret(): string {
	return `whsec_${randomBytes(32).toString("base64url")}`;
}

/**
 * Encrypts a signing secret to be stored.
 *
 * @param key The instance's key.
 * @param secret The secret.
 * @returns The sealed secret.
 */
export function sealSecret(key: Buffer, secret: string): string {
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	const sealed = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);

	return [
		VERSION,
		...[nonce, sealed, cipher.getAuthTag()].map(part => part.toString("base64url"))
	].join(".");
}

/**
 * Decrypts a stored signing secret.
 *
 * @param key The instance's key.
 * @param stored The sealed secret.
 * @returns The secret.
 * @throws If it isn't sealed with this key, or was changed.
 */
export function openSecret(key: Buffer, stored: string): string {
	const [version, nonce, sealed, tag] = stored.split(".");

	if (version !== VERSION || !nonce || !sealed || !tag)
		throw new Error("A webhook secret isn't in a form that can be read.");

	const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(nonce, "base64url"));

	decipher.setAuthTag(Buffer.from(tag, "base64url"));

	return Buffer.concat([
		decipher.update(Buffer.from(sealed, "base64url")),
		decipher.final()
	]).toString("utf8");
}

/**
 * The most keys an app holds in a server, besides those being rotated out.
 */
export const MAX_KEYS = 5;

/**
 * The most working keys an app holds in a server, counting those being rotated out.
 */
export const MAX_WORKING_KEYS = 10;

/**
 * The most older versions of one kind kept.
 */
export const MAX_OLD_VERSIONS = 5;

/**
 * The most versions of an app's kinds kept in one server.
 */
export const MAX_VERSIONS = 200;

/**
 * A day, in milliseconds.
 */
const DAY_MS = 86_400_000;

/**
 * How long a revoked or expired key is kept, so its use can still be told apart from a wrong key.
 */
const DEAD_KEY_KEPT_MS = 30 * DAY_MS;

/**
 * How often a key's last use is written, at most, in milliseconds.
 */
const TOUCH_MS = 60_000;

/**
 * What the plugin store works with.
 */
export interface PluginStoreDependencies {
	/** The database. */
	readonly database: Kysely<DB>;

	/** The current time. */
	now(): Date;

	/** Random bytes, for keys' IDs and secrets. */
	random(bytes: number): Buffer;
}

/**
 * What a key may do.
 */
export interface KeyScope {
	/** Its name, for moderators. */
	readonly name: string;

	/** The only kinds it may send. Empty allows all the app declares. */
	readonly kinds: readonly string[];

	/** Its own limit, no higher than the server's. Null takes the server's. */
	readonly requestsPerMinute: number | null;
}

/**
 * A plugin key, without its secret.
 */
export interface PluginKeyRecord extends KeyScope {
	/** Its ID. */
	readonly id: string;

	/** Its app. */
	readonly appId: string;

	/** When it was made. */
	readonly createdAt: Date;

	/** Who made it. */
	readonly createdBy: string;

	/** When it stops working, as set when it was rotated. */
	readonly expiresAt: Date | null;

	/** When it was revoked. */
	readonly revokedAt: Date | null;

	/** When it was last used. */
	readonly lastUsedAt: Date | null;

	/** Where it was last used from. */
	readonly lastIp: string | null;
}

/**
 * When an app was last heard from in a server, and what it sent today.
 */
export interface PluginAppRecord {
	/** When it was last heard from. */
	readonly heardAt: Date;

	/** When it last sent a signal that was taken. */
	readonly signalAt: Date | null;

	/** Signals taken today, UTC. */
	readonly accepted: number;

	/** Signals refused today, UTC. */
	readonly refused: number;
}

/**
 * Where an app's notices go, and how the last went.
 */
export interface PluginWebhookRecord {
	/** The address. */
	readonly url: string;

	/** When a notice last arrived. */
	readonly deliveredAt: Date | null;

	/** When one last failed. */
	readonly failedAt: Date | null;

	/** A short code of why. */
	readonly failure: string | null;
}

/**
 * What became of making or rotating a key.
 */
export type IssuedKey =
	| { readonly status: "issued"; readonly key: string; readonly keyId: string }
	| { readonly status: "too_many" }
	| { readonly status: "not_found" };

/**
 * Whose a key is, and whether it works.
 */
export type Authentication =
	| { readonly status: "ok"; readonly guildId: string; readonly key: PluginKeyRecord }
	| {
			readonly status: "revoked" | "expired";
			readonly guildId: string;
			readonly key: PluginKeyRecord;
	  }
	| { readonly status: "unknown" };

/**
 * What became of a manifest.
 */
export type Declared =
	| { readonly status: "declared" }
	| {
			readonly status: "refused";
			readonly kind: string;
			readonly why: "older" | "changed";
	  };

/**
 * Keeps each server's plugin keys, the kinds its apps declared, when they were last heard from,
 * and where their notices go.
 */
export class PluginStore {
	/**
	 * What the store works with.
	 */
	private readonly _dependencies: PluginStoreDependencies;

	/**
	 * @param dependencies What the store works with.
	 */
	public constructor(dependencies: PluginStoreDependencies) {
		this._dependencies = dependencies;
	}

	/**
	 * Makes a key for an app.
	 *
	 * @param guildId The server.
	 * @param appId The app.
	 * @param scope What it may do.
	 * @param createdBy Who made it.
	 * @returns The key, shown this once, or why there's none.
	 */
	public createKey(
		guildId: string,
		appId: string,
		scope: KeyScope,
		createdBy: string
	): Promise<IssuedKey> {
		return this._withApp(guildId, appId, async trx => {
			const working = await this._working(trx, guildId, appId);

			if (
				working.length >= MAX_WORKING_KEYS ||
				working.filter(key => !key.expires_at).length >= MAX_KEYS
			)
				return { status: "too_many" };

			return this._insert(trx, guildId, appId, scope, createdBy);
		});
	}

	/**
	 * Replaces a key with a new one like it. The old one keeps working for a while, so the app can
	 * move over.
	 *
	 * @param guildId The server.
	 * @param keyId The key.
	 * @param overlapMs How long the old one keeps working.
	 * @param createdBy Who rotated it.
	 * @returns The new key, shown this once, or why there's none.
	 */
	public async rotateKey(
		guildId: string,
		keyId: string,
		overlapMs: number,
		createdBy: string
	): Promise<IssuedKey> {
		const found = await this._find(this._dependencies.database, guildId, keyId);

		if (!found) return { status: "not_found" };

		return this._withApp(guildId, found.app_id, async trx => {
			const working = await this._working(trx, guildId, found.app_id);
			const old = working.find(key => key.id === keyId);

			// One already on its way out isn't replaced twice.
			if (!old || old.expires_at) return { status: "not_found" };
			if (working.length >= MAX_WORKING_KEYS) return { status: "too_many" };

			await trx
				.updateTable("PluginKey")
				.set({ expires_at: new Date(this._dependencies.now().getTime() + overlapMs) })
				.where("guild_id", "=", guildId)
				.where("id", "=", keyId)
				.execute();

			return this._insert(
				trx,
				guildId,
				found.app_id,
				{
					name: found.name,
					kinds: found.kinds,
					requestsPerMinute: found.requests_per_minute
				},
				createdBy
			);
		});
	}

	/**
	 * Revokes a key.
	 *
	 * @param guildId The server.
	 * @param keyId The key.
	 * @returns Whether a working key was revoked.
	 */
	public async revokeKey(guildId: string, keyId: string): Promise<boolean> {
		const result = await this._dependencies.database
			.updateTable("PluginKey")
			.set({ revoked_at: this._dependencies.now() })
			.where("guild_id", "=", guildId)
			.where("id", "=", keyId)
			.where("revoked_at", "is", null)
			.executeTakeFirst();

		return result.numUpdatedRows > 0n;
	}

	/**
	 * Lists a server's keys, the oldest first.
	 *
	 * @param guildId The server.
	 * @returns The keys.
	 */
	public async listKeys(guildId: string): Promise<PluginKeyRecord[]> {
		const rows = await this._dependencies.database
			.selectFrom("PluginKey")
			.selectAll()
			.where("guild_id", "=", guildId)
			.orderBy("created_at")
			.orderBy("id")
			.execute();

		return rows.map(keyRecord);
	}

	/**
	 * Checks a key, and notes its use at most once a minute.
	 *
	 * @param key The key as sent.
	 * @param ip Where it was sent from.
	 * @returns Whose it is, and whether it works.
	 */
	public async authenticate(key: string, ip: string | null): Promise<Authentication> {
		const parts = parsePluginKey(key);

		if (!parts) return { status: "unknown" };

		const row = await this._find(this._dependencies.database, parts.guildId, parts.keyId);

		if (!row || !timingSafeEqual(hashOf(parts.secret), Buffer.from(row.secret_hash, "hex")))
			return { status: "unknown" };

		const now = this._dependencies.now();
		const found = { guildId: parts.guildId, key: keyRecord(row) };

		if (row.revoked_at) return { status: "revoked", ...found };
		if (row.expires_at && row.expires_at <= now) return { status: "expired", ...found };

		if (!row.last_used_at || now.getTime() - row.last_used_at.getTime() >= TOUCH_MS)
			await this._dependencies.database
				.updateTable("PluginKey")
				.set({ last_used_at: now, last_ip: ip })
				.where("guild_id", "=", parts.guildId)
				.where("id", "=", parts.keyId)
				.execute();

		return { status: "ok", ...found };
	}

	/**
	 * Takes an app's manifest. A kind may only move to a newer version, and a version never
	 * changes once declared. Kinds left out, and older versions, are kept a while, so signals made
	 * for them still count.
	 *
	 * @param guildId The server.
	 * @param appId The app.
	 * @param manifest The manifest, already checked.
	 * @param graceMs How long an older version is still accepted.
	 * @returns Whether it was declared.
	 */
	public declare(
		guildId: string,
		appId: string,
		manifest: PluginManifest,
		graceMs: number
	): Promise<Declared> {
		return this._withApp(guildId, appId, async trx => {
			const rows = await trx
				.selectFrom("PluginKindVersion")
				.selectAll()
				.where("guild_id", "=", guildId)
				.where("app_id", "=", appId)
				.execute();
			const latest = new Map<string, (typeof rows)[number]>();

			for (const row of rows)
				if (row.version > (latest.get(row.kind)?.version ?? 0))
					latest.set(row.kind, row);

			for (const declared of manifest.kinds) {
				const known = latest.get(declared.kind);

				if (!known) continue;
				if (known.version > declared.version)
					return { status: "refused", kind: declared.kind, why: "older" };
				if (
					known.version === declared.version &&
					canonical(known.declaration) !== canonical(declared)
				)
					return { status: "refused", kind: declared.kind, why: "changed" };
			}

			const now = this._dependencies.now();
			const current = new Map(manifest.kinds.map(kind => [kind.kind, kind.version]));

			for (const row of rows)
				if (!row.superseded_at && current.get(row.kind) !== row.version)
					await this._version(trx, guildId, appId, row)
						.set({ superseded_at: now })
						.execute();

			for (const declared of manifest.kinds) {
				const known = latest.get(declared.kind);

				if (known?.version === declared.version) {
					// A kind declared again after being left out.
					if (known.superseded_at)
						await this._version(trx, guildId, appId, known)
							.set({ superseded_at: null })
							.execute();
				} else
					await trx
						.insertInto("PluginKindVersion")
						.values({
							guild_id: guildId,
							app_id: appId,
							kind: declared.kind,
							version: declared.version,
							declaration: json(declared),
							declared_at: now
						})
						.execute();
			}

			await this._forget(trx, guildId, appId, new Date(now.getTime() - graceMs));

			return { status: "declared" };
		});
	}

	/**
	 * Notes that an app was heard from, with what it sent.
	 *
	 * @param guildId The server.
	 * @param appId The app.
	 * @param counts Its signals taken and refused.
	 * @returns A promise that resolves once noted.
	 */
	public async heard(
		guildId: string,
		appId: string,
		counts: { readonly accepted: number; readonly refused: number } = {
			accepted: 0,
			refused: 0
		}
	): Promise<void> {
		const now = this._dependencies.now();
		const day = now.toISOString().slice(0, 10);
		const { accepted, refused } = counts;

		await this._dependencies.database
			.insertInto("PluginAppState")
			.values({
				guild_id: guildId,
				app_id: appId,
				heard_at: now,
				signal_at: accepted ? now : null,
				day,
				accepted,
				refused
			})
			.onConflict(conflict =>
				conflict.columns(["guild_id", "app_id"]).doUpdateSet({
					heard_at: now,
					...(accepted ? { signal_at: now } : {}),
					day,
					accepted: sql<number>`case when "PluginAppState"."day" = ${day} then "PluginAppState"."accepted" else 0 end + ${accepted}`,
					refused: sql<number>`case when "PluginAppState"."day" = ${day} then "PluginAppState"."refused" else 0 end + ${refused}`
				})
			)
			.execute();
	}

	/**
	 * Reads when each of a server's apps was last heard from.
	 *
	 * @param guildId The server.
	 * @returns Each app's state, by its ID.
	 */
	public async states(guildId: string): Promise<Map<string, PluginAppRecord>> {
		const rows = await this._dependencies.database
			.selectFrom("PluginAppState")
			.selectAll()
			.where("guild_id", "=", guildId)
			.execute();
		const today = this._dependencies.now().toISOString().slice(0, 10);

		return new Map(
			rows.map(row => [
				row.app_id,
				{
					heardAt: row.heard_at,
					signalAt: row.signal_at,
					accepted: row.day === today ? row.accepted : 0,
					refused: row.day === today ? row.refused : 0
				}
			])
		);
	}

	/**
	 * Disconnects an app: its keys are revoked, its kinds retired, and its state, webhook, and
	 * waiting notices dropped.
	 *
	 * @param guildId The server.
	 * @param appId The app.
	 * @returns A promise that resolves once it's disconnected.
	 */
	public async disconnect(guildId: string, appId: string): Promise<void> {
		const now = this._dependencies.now();

		await this._withApp(guildId, appId, async trx => {
			await trx
				.updateTable("PluginKey")
				.set({ revoked_at: now })
				.where("guild_id", "=", guildId)
				.where("app_id", "=", appId)
				.where("revoked_at", "is", null)
				.execute();
			await trx
				.updateTable("PluginKindVersion")
				.set({ superseded_at: now })
				.where("guild_id", "=", guildId)
				.where("app_id", "=", appId)
				.where("superseded_at", "is", null)
				.execute();

			for (const table of ["PluginAppState", "PluginWebhook", "PluginNotice"] as const)
				await trx
					.deleteFrom(table)
					.where("guild_id", "=", guildId)
					.where("app_id", "=", appId)
					.execute();
		});
	}

	/**
	 * Sets where an app's notices go.
	 *
	 * @param guildId The server.
	 * @param appId The app.
	 * @param webhook The address, and the signing secret, encrypted.
	 * @param setBy Who set it.
	 * @returns Whether it was new, moved, or only given a new secret.
	 */
	public setWebhook(
		guildId: string,
		appId: string,
		webhook: { readonly url: string; readonly secret: string },
		setBy: string
	): Promise<"set" | "changed" | "new_secret"> {
		return this._withApp(guildId, appId, async trx => {
			const old = await trx
				.selectFrom("PluginWebhook")
				.select("url")
				.where("guild_id", "=", guildId)
				.where("app_id", "=", appId)
				.executeTakeFirst();
			const values = {
				...webhook,
				set_at: this._dependencies.now(),
				set_by: setBy,
				delivered_at: null,
				failed_at: null,
				failure: null,
				is_reported: false
			};

			await trx
				.insertInto("PluginWebhook")
				.values({ guild_id: guildId, app_id: appId, ...values })
				.onConflict(conflict =>
					conflict.columns(["guild_id", "app_id"]).doUpdateSet(values)
				)
				.execute();

			return !old ? "set" : old.url === webhook.url ? "new_secret" : "changed";
		});
	}

	/**
	 * Stops an app's notices, dropping those waiting.
	 *
	 * @param guildId The server.
	 * @param appId The app.
	 * @returns Whether there was a webhook.
	 */
	public removeWebhook(guildId: string, appId: string): Promise<boolean> {
		return this._withApp(guildId, appId, async trx => {
			await trx
				.deleteFrom("PluginNotice")
				.where("guild_id", "=", guildId)
				.where("app_id", "=", appId)
				.execute();

			const result = await trx
				.deleteFrom("PluginWebhook")
				.where("guild_id", "=", guildId)
				.where("app_id", "=", appId)
				.executeTakeFirst();

			return result.numDeletedRows > 0n;
		});
	}

	/**
	 * Reads where a server's apps' notices go.
	 *
	 * @param guildId The server.
	 * @returns Each app's webhook, by its ID.
	 */
	public async webhooks(guildId: string): Promise<Map<string, PluginWebhookRecord>> {
		const rows = await this._dependencies.database
			.selectFrom("PluginWebhook")
			.select(["app_id", "url", "delivered_at", "failed_at", "failure"])
			.where("guild_id", "=", guildId)
			.execute();

		return new Map(
			rows.map(row => [
				row.app_id,
				{
					url: row.url,
					deliveredAt: row.delivered_at,
					failedAt: row.failed_at,
					failure: row.failure
				}
			])
		);
	}

	/**
	 * Drops versions no longer accepted, and keys long dead, across every server.
	 *
	 * @param graceMs How long an older version is still accepted.
	 * @returns A promise that resolves once they're dropped.
	 */
	public async prune(graceMs: number): Promise<void> {
		const now = this._dependencies.now().getTime();
		const dead = new Date(now - DEAD_KEY_KEPT_MS);

		await this._dependencies.database
			.deleteFrom("PluginKindVersion")
			.where("superseded_at", "<", new Date(now - graceMs))
			.execute();
		await this._dependencies.database
			.deleteFrom("PluginKey")
			.where(eb => eb.or([eb("revoked_at", "<", dead), eb("expires_at", "<", dead)]))
			.execute();
	}

	/**
	 * Lists the kinds an app declares in a server now.
	 *
	 * @param guildId The server.
	 * @param appId The app.
	 * @returns The declarations, by kind.
	 */
	public async currentKinds(guildId: string, appId: string): Promise<PluginKindDeclaration[]> {
		const rows = await this._dependencies.database
			.selectFrom("PluginKindVersion")
			.select("declaration")
			.where("guild_id", "=", guildId)
			.where("app_id", "=", appId)
			.where("superseded_at", "is", null)
			.orderBy("kind")
			.execute();

		return rows.flatMap(row => readDeclaration(row.declaration) ?? []);
	}

	/**
	 * Finds a version of a kind signals may still be made for.
	 *
	 * @param guildId The server.
	 * @param appId The app.
	 * @param kind The kind.
	 * @param version The version.
	 * @param graceMs How long an older version is still accepted.
	 * @returns Its declaration, or null where it isn't accepted.
	 */
	public async acceptedVersion(
		guildId: string,
		appId: string,
		kind: string,
		version: number,
		graceMs: number
	): Promise<PluginKindDeclaration | null> {
		const row = await this._dependencies.database
			.selectFrom("PluginKindVersion")
			.select(["declaration", "superseded_at"])
			.where("guild_id", "=", guildId)
			.where("app_id", "=", appId)
			.where("kind", "=", kind)
			.where("version", "=", version)
			.executeTakeFirst();

		if (
			!row ||
			(row.superseded_at &&
				row.superseded_at.getTime() <= this._dependencies.now().getTime() - graceMs)
		)
			return null;

		return readDeclaration(row.declaration);
	}

	/**
	 * Runs work on one app's records in a server, one change at a time.
	 *
	 * @param guildId The server.
	 * @param appId The app.
	 * @param run The work.
	 * @returns What the work returns.
	 */
	private _withApp<Result>(
		guildId: string,
		appId: string,
		run: (trx: Transaction<DB>) => Promise<Result>
	): Promise<Result> {
		return this._dependencies.database.transaction().execute(async trx => {
			await sql`select pg_advisory_xact_lock(hashtextextended(${`plugin:${guildId}:${appId}`}, 0))`.execute(
				trx
			);

			return run(trx);
		});
	}

	/**
	 * Finds a key.
	 *
	 * @param database The database or transaction.
	 * @param guildId The server.
	 * @param keyId The key.
	 * @returns The key's row, or undefined.
	 */
	private _find(
		database: Kysely<DB>,
		guildId: string,
		keyId: string
	): Promise<PluginKey | undefined> {
		return database
			.selectFrom("PluginKey")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("id", "=", keyId)
			.executeTakeFirst();
	}

	/**
	 * Lists an app's working keys, dropping those long dead.
	 *
	 * @param trx The transaction.
	 * @param guildId The server.
	 * @param appId The app.
	 * @returns The keys' IDs, and when those being rotated out stop.
	 */
	private async _working(
		trx: Transaction<DB>,
		guildId: string,
		appId: string
	): Promise<{ id: string; expires_at: Date | null }[]> {
		const now = this._dependencies.now();
		const long = new Date(now.getTime() - DEAD_KEY_KEPT_MS);

		await trx
			.deleteFrom("PluginKey")
			.where("guild_id", "=", guildId)
			.where("app_id", "=", appId)
			.where(eb => eb.or([eb("revoked_at", "<", long), eb("expires_at", "<", long)]))
			.execute();

		return trx
			.selectFrom("PluginKey")
			.select(["id", "expires_at"])
			.where("guild_id", "=", guildId)
			.where("app_id", "=", appId)
			.where("revoked_at", "is", null)
			.where(eb => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now)]))
			.execute();
	}

	/**
	 * Makes a key. Only a hash of its secret is kept.
	 *
	 * @param trx The transaction.
	 * @param guildId The server.
	 * @param appId The app.
	 * @param scope What it may do.
	 * @param createdBy Who made it.
	 * @returns The key.
	 */
	private async _insert(
		trx: Transaction<DB>,
		guildId: string,
		appId: string,
		scope: KeyScope,
		createdBy: string
	): Promise<IssuedKey> {
		const keyId = this._dependencies.random(8).toString("hex");
		const secret = this._dependencies.random(32).toString("base64url");

		await trx
			.insertInto("PluginKey")
			.values({
				guild_id: guildId,
				id: keyId,
				app_id: appId,
				name: scope.name,
				secret_hash: hashOf(secret).toString("hex"),
				kinds: [...scope.kinds],
				requests_per_minute: scope.requestsPerMinute,
				created_at: this._dependencies.now(),
				created_by: createdBy
			})
			.execute();

		return { status: "issued", keyId, key: formatPluginKey({ guildId, keyId, secret }) };
	}

	/**
	 * Starts an update of one version of a kind.
	 *
	 * @param trx The transaction.
	 * @param guildId The server.
	 * @param appId The app.
	 * @param row The kind and version.
	 * @returns The update.
	 */
	private _version(
		trx: Transaction<DB>,
		guildId: string,
		appId: string,
		row: { readonly kind: string; readonly version: number }
	) {
		return trx
			.updateTable("PluginKindVersion")
			.where("guild_id", "=", guildId)
			.where("app_id", "=", appId)
			.where("kind", "=", row.kind)
			.where("version", "=", row.version);
	}

	/**
	 * Drops older versions past the grace, past the most kept of a kind, or past the most kept in
	 * all.
	 *
	 * @param trx The transaction.
	 * @param guildId The server.
	 * @param appId The app.
	 * @param before Versions retired before this go.
	 * @returns A promise that resolves once they're dropped.
	 */
	private async _forget(
		trx: Transaction<DB>,
		guildId: string,
		appId: string,
		before: Date
	): Promise<void> {
		const rows = await trx
			.selectFrom("PluginKindVersion")
			.select(["kind", "version", "superseded_at"])
			.where("guild_id", "=", guildId)
			.where("app_id", "=", appId)
			.orderBy("superseded_at", "desc")
			.orderBy("version", "desc")
			.execute();
		const kept = new Map<string, number>();
		let total = rows.filter(row => !row.superseded_at).length;

		for (const row of rows) {
			if (!row.superseded_at) continue;

			const older = kept.get(row.kind) ?? 0;

			if (row.superseded_at > before && older < MAX_OLD_VERSIONS && total < MAX_VERSIONS) {
				kept.set(row.kind, older + 1);
				total++;
				continue;
			}

			await trx
				.deleteFrom("PluginKindVersion")
				.where("guild_id", "=", guildId)
				.where("app_id", "=", appId)
				.where("kind", "=", row.kind)
				.where("version", "=", row.version)
				.execute();
		}
	}
}

/**
 * Hashes a key's secret.
 *
 * @param secret The secret.
 * @returns Its hash.
 */
function hashOf(secret: string): Buffer {
	return createHash("sha256").update(secret).digest();
}

/**
 * Writes a value as JSON with its keys sorted, so equal declarations compare equal.
 *
 * @param value The value.
 * @returns The JSON.
 */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_, entry: unknown) =>
		entry && typeof entry === "object" && !Array.isArray(entry)
			? Object.fromEntries(
					Object.entries(entry).sort(([first], [second]) =>
						first < second ? -1 : 1
					)
				)
			: entry
	);
}

/**
 * Reads a stored declaration.
 *
 * @param stored The stored JSON.
 * @returns The declaration, or null for one that no longer reads.
 */
function readDeclaration(stored: unknown): PluginKindDeclaration | null {
	const parsed = PluginKindDeclarationSchema.safeParse(stored);

	return parsed.success ? parsed.data : null;
}

/**
 * Describes a key's row without its secret.
 *
 * @param row The row.
 * @returns The key.
 */
function keyRecord(row: PluginKey): PluginKeyRecord {
	return {
		id: row.id,
		appId: row.app_id,
		name: row.name,
		kinds: row.kinds,
		requestsPerMinute: row.requests_per_minute,
		createdAt: row.created_at,
		createdBy: row.created_by,
		expiresAt: row.expires_at,
		revokedAt: row.revoked_at,
		lastUsedAt: row.last_used_at,
		lastIp: row.last_ip
	};
}

/**
 * An app's name and ID, as a server or the instance named it.
 */
interface NamedApp {
	/** The app. */
	readonly id: string;

	/** Its name. A registered app's lives in the instance's config. */
	readonly name: string | null;
}

/**
 * Names a plugin app: a server's own by the name it gave, a registered one by the instance's.
 *
 * @param appId The app.
 * @param own The server's apps.
 * @param registered The instance's registered apps.
 * @returns The name.
 */
export function appName(
	appId: string,
	own: readonly NamedApp[],
	registered: readonly NamedApp[]
): string {
	const mine = own.find(app => app.id === appId)?.name;

	return mine
		? `${mine}, this server's app`
		: (registered.find(app => app.id === appId)?.name ?? appId);
}

/**
 * Names a signal kind, saying which app a plugin's comes from.
 *
 * @param definition The kind.
 * @param own The server's apps.
 * @param registered The instance's registered apps.
 * @returns The name.
 */
export function attributedLabel(
	definition: Pick<SignalKindDefinition, "label" | "appId">,
	own: readonly NamedApp[],
	registered: readonly NamedApp[]
): string {
	const { appId, label } = definition;

	return appId === undefined ? label : `${label} (via ${appName(appId, own, registered)})`;
}

/**
 * A server's plugin settings.
 */
type Plugins = Pick<DetectionConfig["plugins"], "apps">;

/**
 * The instance's registered apps.
 */
type Registered = readonly { readonly id: string; readonly name: string }[];

/**
 * A plugin change a save made, for the audit log.
 */
export interface PluginChange {
	/** What changed. */
	readonly action: Extract<DashboardAuditAction, `plugin_${string}`>;

	/** The app or kind. */
	readonly note: string;
}

/**
 * What a moderator asked a key to be.
 */
export interface KeyRequest {
	/** The app. */
	readonly appId: string;

	/** The key's name. */
	readonly name: string;

	/** The only kinds it may send. */
	readonly kinds: readonly string[];

	/** Its own limit, or null for the server's. */
	readonly requestsPerMinute: number | null;
}

/**
 * Finds what keeps plugin settings from being saved: an app the instance doesn't register, or a
 * plugin kind's weight set among Repaint's own signals rather than under its app.
 *
 * @param before The saved settings.
 * @param after The settings being saved.
 * @param registered The instance's registered apps.
 * @returns The problem, or null.
 */
export function pluginSaveProblem(
	before: Pick<DetectionConfig, "plugins" | "signals">,
	after: Pick<DetectionConfig, "plugins" | "signals">,
	registered: Registered
): string | null {
	const known = new Set(registered.map(app => app.id));
	const connected = new Set(before.plugins.apps.map(app => app.id));
	// One saved before the instance dropped it doesn't hold up other changes.
	const unknown = after.plugins.apps.find(
		app => !app.id.startsWith("own.") && !known.has(app.id) && !connected.has(app.id)
	);

	if (unknown) return `"${unknown.id}" isn't an app this Repaint instance has registered.`;

	const stray = Object.keys(after.signals).find(
		kind =>
			!before.signals[kind] &&
			after.plugins.apps.some(app => kind.startsWith(`${app.id}.`))
	);

	return stray ? `Set how "${stray}" counts where its app is connected, under Plugins.` : null;
}

/**
 * Lists the apps a save disconnected.
 *
 * @param before The saved settings.
 * @param after The settings saved.
 * @returns The apps' IDs.
 */
export function disconnectedApps(before: Plugins, after: Plugins): string[] {
	const kept = new Set(after.apps.map(app => app.id));

	return before.apps.map(app => app.id).filter(id => !kept.has(id));
}

/**
 * Lists the apps connected and disconnected, and the kinds turned on and off, by a save.
 *
 * @param before The saved settings.
 * @param after The settings saved.
 * @returns The changes.
 */
export function pluginChanges(before: Plugins, after: Plugins): PluginChange[] {
	const was = new Set(before.apps.map(app => app.id));
	const is = new Set(after.apps.map(app => app.id));
	const kinds = (plugins: Plugins) =>
		new Set(plugins.apps.flatMap(app => app.kinds.map(kind => kind.kind)));
	const wasOn = kinds(before);
	const isOn = kinds(after);

	return [
		...[...is]
			.filter(id => !was.has(id))
			.map(id => ({ action: "plugin_app_connected" as const, note: id })),
		...[...was]
			.filter(id => !is.has(id))
			.map(id => ({ action: "plugin_app_disconnected" as const, note: id })),
		...[...isOn]
			.filter(kind => !wasOn.has(kind))
			.map(kind => ({ action: "plugin_kind_on" as const, note: kind })),
		...[...wasOn]
			.filter(kind => !isOn.has(kind))
			.map(kind => ({ action: "plugin_kind_off" as const, note: kind }))
	];
}

/**
 * Checks what a moderator asked a key to be.
 *
 * @param data The request, the server's plugin settings and limits, the registered apps, and the
 * kinds the app declares.
 * @returns The key's scope, or what's wrong.
 */
export function readKeyRequest(data: {
	readonly request: KeyRequest;
	readonly plugins: DetectionConfig["plugins"];
	readonly appLimit: number;
	readonly requestLimit: number;
	readonly registered: Registered;
	readonly declared: readonly Pick<PluginKindDeclaration, "kind">[];
}): { name: string; kinds: string[]; requestsPerMinute: number | null } | { problem: string } {
	const { request, plugins, appLimit, requestLimit, registered, declared } = data;
	const app = activePluginApps({ plugins }, appLimit).find(entry => entry.id === request.appId);

	if (!app) return { problem: "Connect the app and save before making it a key." };
	if (!app.id.startsWith("own.") && !registered.some(entry => entry.id === app.id))
		return { problem: "This Repaint instance no longer registers that app." };

	const kinds = [...new Set(request.kinds)];
	const ofApp = new Set([
		...declared.map(kind => kind.kind),
		...app.kinds.map(kind => kind.kind)
	]);

	if (kinds.some(kind => !ofApp.has(kind)))
		return { problem: "A key can only be limited to kinds the app has declared." };
	if (request.requestsPerMinute !== null && request.requestsPerMinute > requestLimit)
		return { problem: `This server's plan allows ${requestLimit} requests a minute.` };

	return { name: request.name, kinds, requestsPerMinute: request.requestsPerMinute };
}

/**
 * Says how each app is doing.
 *
 * @param apps The apps, named.
 * @param states When each was last heard from.
 * @param quietAfterMinutes How long an app may be quiet.
 * @param now The time, in milliseconds.
 * @param webhooks Each app's webhook.
 * @returns Each app's health.
 */
export function pluginHealth(
	apps: readonly { readonly id: string; readonly name: string }[],
	states: ReadonlyMap<string, PluginAppRecord>,
	quietAfterMinutes: number,
	now: number,
	webhooks: ReadonlyMap<string, Pick<PluginWebhookRecord, "failedAt">>
): DashboardPluginHealth[] {
	return apps.map(app => {
		const state = states.get(app.id);
		const heardAt = state?.heardAt.getTime() ?? null;

		return {
			name: app.name,
			heardAt,
			isQuiet: heardAt === null || now - heardAt > quietAfterMinutes * 60_000,
			accepted: state?.accepted ?? 0,
			refused: state?.refused ?? 0,
			isWebhookFailing: Boolean(webhooks.get(app.id)?.failedAt)
		};
	});
}
