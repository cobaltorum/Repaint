import { createServerFn } from "@tanstack/react-start";
import { getRequestHeader, getRequestIP } from "@tanstack/react-start/server";
import { DB, normalizePostgresSslMode } from "@repaint/database";
import { R2Storage, r2FromEnv } from "@repaint/storage";
import { MAX_ENCRYPTED_TRANSCRIPT_BYTES, TranscriptIdSchema } from "@repaint/transcripts";
import { Kysely } from "kysely";
import { PostgresJSDialect } from "kysely-postgres-js";

import postgres from "postgres";

/**
 * The viewer's lazy connection. Production credentials should only allow SELECT on Transcript,
 * TranscriptMedia, and TranscriptMediaReference.
 */
let database: Kysely<DB> | undefined;

/** The R2 bucket saved media is read from, created on first use; null when R2 isn't configured. */
let storage: R2Storage | null | undefined;

/** How long a signed media link works, in seconds. */
const MEDIA_LINK_SECONDS = 3_600;

/** The most saved media one transcript can show. */
const MAX_TRANSCRIPT_MEDIA = 1_000;

/** Process-wide request budget for the current minute. */
let requests = 0;
let windowStarted = Date.now();
let active = 0;

/** The most requests one address makes in a minute, so one visitor can't use up the budget. */
const ADDRESS_LIMIT = 60;

/** The most addresses counted in a minute. Past it, a new address goes uncounted. */
const MAX_ADDRESSES = 50_000;

/** Each address's requests this minute. Kept in memory for the minute only, never stored or logged. */
const addresses = new Map<string, number>();

/**
 * Finds the caller's address: from the header set in TRANSCRIPTS_ADDRESS_HEADER, or the last entry
 * of X-Forwarded-For. The proxy in front adds that one, so entries before it, which the caller
 * could have sent itself, are ignored.
 *
 * @returns The address, or "unknown".
 */
function callerAddress(): string {
	const header = process.env.TRANSCRIPTS_ADDRESS_HEADER || "x-forwarded-for";
	const forwarded = getRequestHeader(header)?.split(",").at(-1)?.trim();

	return forwarded || getRequestIP() || "unknown";
}

/**
 * Counts a request against this minute's budget, overall and for the caller's address.
 *
 * @returns Whether it fits.
 */
function admit(): boolean {
	if (Date.now() - windowStarted >= 60_000) {
		requests = 0;
		windowStarted = Date.now();
		addresses.clear();
	}

	const address = callerAddress();
	const made = (addresses.get(address) ?? 0) + 1;

	if (made > 1 || addresses.size < MAX_ADDRESSES) addresses.set(address, made);
	if (made > ADDRESS_LIMIT) return false;

	return ++requests <= 600;
}

/**
 * Retrieves ciphertext only; the browser never submits its fragment key to this function.
 *
 * @param options - TanStack's server-function invocation options.
 * @param options.data - The validated 32-character transcript identifier, without its fragment key.
 * @returns Base64 ciphertext when ready, or a busy, missing/expired, or unavailable status.
 * @remarks Storage failures are returned as unavailable; malformed identifiers fail input validation.
 */
export const getTranscript = createServerFn({ method: "GET" })
	.validator(TranscriptIdSchema)
	.handler(async ({ data: id }) => {
		if (active >= 8 || !admit()) return { status: "busy" as const };
		active++;

		try {
			const transcript = await getDatabase()
				.selectFrom("Transcript")
				.select("payload")
				.where("id", "=", id)
				.where(eb =>
					eb.or([eb("expires_at", "is", null), eb("expires_at", ">", new Date())])
				)
				.executeTakeFirst();

			if (!transcript) return { status: "missing" as const };
			if (transcript.payload.byteLength > MAX_ENCRYPTED_TRANSCRIPT_BYTES)
				return { status: "unavailable" as const };

			return { status: "ready" as const, payload: transcript.payload.toString("base64") };
		} catch {
			return { status: "unavailable" as const };
		} finally {
			active--;
		}
	});

/**
 * A saved attachment's link, and what was cut from it to fit the server's limit.
 */
export interface SavedMediaLink {
	/** The short-lived signed link. */
	url: string;

	/** How the saved copy differs from the original, or null when it's the whole file. */
	note: string | null;
}

/**
 * Writes seconds as m:ss.
 *
 * @param seconds - The length in seconds.
 * @returns The length, such as 2:05.
 */
function clock(seconds: number): string {
	const whole = Math.round(seconds);

	return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/**
 * Writes a size in bytes the way people read it.
 *
 * @param bytes - The size.
 * @returns The size, such as 312 MB.
 */
function size(bytes: number): string {
	const units = ["bytes", "KB", "MB", "GB"];
	let value = bytes;
	let unit = 0;

	while (value >= 1000 && unit < units.length - 1) {
		value /= 1000;
		unit++;
	}

	return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

/**
 * Says how a saved copy differs from the original attachment.
 *
 * @param row - The saved media's trim details.
 * @returns The note, or null when the whole file was saved.
 */
export function savedMediaNote(row: {
	original_size: string | null;
	kept_seconds: number | null;
	duration_seconds: number | null;
}): string | null {
	if (row.original_size === null) return null;
	if (row.kept_seconds === null) return `Compressed from ${size(Number(row.original_size))}.`;

	return row.duration_seconds === null
		? `Shows the first ${clock(row.kept_seconds)} of a ${size(Number(row.original_size))} file.`
		: `Shows the first ${clock(row.kept_seconds)} of ${clock(row.duration_seconds)}.`;
}

/**
 * Creates short-lived links to a transcript's saved media. Anyone holding the transcript's ID can
 * see which media it shows, so the ID is the only check, as it is for the transcript itself.
 *
 * @param options - TanStack's server-function invocation options.
 * @param options.data - The validated transcript identifier.
 * @returns Each saved media ID's signed link, or unavailable when media can't be served. Media a
 * storage cleanup removed has no link.
 */
export const getTranscriptMedia = createServerFn({ method: "GET" })
	.validator(TranscriptIdSchema)
	.handler(async ({ data: id }) => {
		if (storage === undefined) storage = r2FromEnv(process.env);
		if (!storage) return { status: "unavailable" as const };

		if (!admit()) return { status: "unavailable" as const };

		const bucket = storage;

		try {
			const rows = await getDatabase()
				.selectFrom("TranscriptMediaReference")
				.innerJoin(
					"TranscriptMedia",
					"TranscriptMedia.id",
					"TranscriptMediaReference.media_id"
				)
				.innerJoin(
					"Transcript",
					"Transcript.id",
					"TranscriptMediaReference.transcript_id"
				)
				.select([
					"TranscriptMedia.id",
					"TranscriptMedia.r2_key",
					"TranscriptMedia.original_size",
					"TranscriptMedia.kept_seconds",
					"TranscriptMedia.duration_seconds"
				])
				.where("TranscriptMediaReference.transcript_id", "=", id)
				.where(eb =>
					eb.or([
						eb("Transcript.expires_at", "is", null),
						eb("Transcript.expires_at", ">", new Date())
					])
				)
				.limit(MAX_TRANSCRIPT_MEDIA)
				.execute();

			const urls = Object.fromEntries(
				await Promise.all(
					rows.map(
						async row =>
							[
								row.id,
								{
									url: await bucket.signedUrl(
										row.r2_key,
										MEDIA_LINK_SECONDS
									),
									note: savedMediaNote(row)
								} satisfies SavedMediaLink
							] as const
					)
				)
			);

			return { status: "ready" as const, urls };
		} catch {
			return { status: "unavailable" as const };
		}
	});

/**
 * Gets the viewer's database connection, opening it on first use.
 *
 * @returns The connection.
 * @throws If the database isn't configured.
 */
function getDatabase(): Kysely<DB> {
	if (!database) {
		if (!process.env.TRANSCRIPTS_DATABASE_URL)
			throw new Error("Missing transcript database configuration.");

		const connection = postgres(
			normalizePostgresSslMode(process.env.TRANSCRIPTS_DATABASE_URL),
			{
				max: 4,
				connect_timeout: 5,
				connection: { statement_timeout: 5_000 }
			}
		);

		database = new Kysely<DB>({ dialect: new PostgresJSDialect({ postgres: connection }) });
	}

	return database;
}
