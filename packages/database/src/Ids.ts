import { sql, type Kysely } from "kysely";
import type { DB } from "./Schema.js";

/**
 * The tables whose IDs count up from 1 in each server.
 */
export type CountedTable =
	| "AuditEntry"
	| "BanRequest"
	| "CustomCommandRun"
	| "DetectionAccountLink"
	| "DetectionAction"
	| "DetectionCase"
	| "DetectionCaseEvent"
	| "DetectionGap"
	| "DetectionName"
	| "DetectionSignal"
	| "DetectionSkip"
	| "Infraction"
	| "InfractionEvidence"
	| "InfractionRemovalJob"
	| "MessageReport"
	| "ModeratorNote"
	| "TierGrant";

/**
 * Gives out the next IDs for a table in a server. Inside a transaction, the server's counter for
 * that table stays locked until it ends, so IDs are given out in the order rows are written, and a
 * transaction that rolls back takes its count back with it. Counted outside one, an ID whose row
 * is never written is skipped.
 *
 * @param database The database or transaction to count in.
 * @param guildId The server.
 * @param table The table the IDs are for.
 * @param count How many IDs to give out.
 * @returns The IDs, in order.
 */
export async function nextIds(
	database: Kysely<DB>,
	guildId: string,
	table: CountedTable,
	count: number
): Promise<number[]> {
	if (count <= 0) return [];

	const { value } = await database
		.insertInto("IdCounter")
		.values({ guild_id: guildId, kind: table, value: count })
		.onConflict(conflict =>
			conflict
				.columns(["guild_id", "kind"])
				.doUpdateSet({ value: sql<number>`"IdCounter"."value" + excluded."value"` })
		)
		.returning("value")
		.executeTakeFirstOrThrow();

	return Array.from({ length: count }, (_, index) => value - count + 1 + index);
}

/**
 * Gives out the next ID for a table in a server.
 *
 * @param database The database or transaction to count in.
 * @param guildId The server.
 * @param table The table the ID is for.
 * @returns The ID.
 */
export async function nextId(
	database: Kysely<DB>,
	guildId: string,
	table: CountedTable
): Promise<number> {
	const [id] = await nextIds(database, guildId, table, 1);

	return id!;
}

/**
 * The largest ID a PostgreSQL integer column holds.
 */
export const MAX_RECORD_ID = 2_147_483_647;

/**
 * Reads a record ID someone typed or that a custom ID carried, with or without a leading `#`.
 *
 * @param value The text.
 * @returns The ID, or null when the text isn't one.
 */
export function parseRecordId(value: string | null | undefined): number | null {
	const match = value?.trim().match(/^#?(\d{1,10})$/);
	const id = match ? Number(match[1]) : 0;

	return id >= 1 && id <= MAX_RECORD_ID ? id : null;
}
