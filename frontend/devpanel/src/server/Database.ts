import type { DB } from "@repaint/database";
import { Kysely } from "kysely";
import { PostgresJSDialect } from "kysely-postgres-js";

import { getPanelEnvironment, log } from "./Environment";

import postgres from "postgres";

/** How long any one statement may run before Postgres cancels it, in milliseconds. */
const STATEMENT_TIMEOUT_MS = 30_000;

let connection: postgres.Sql | null = null;
let readConnection: postgres.Sql | null = null;
let database: Kysely<DB> | null = null;

/**
 * Connects to Postgres.
 *
 * @param url The login to connect as.
 * @returns The connection.
 */
function connect(url: string): postgres.Sql {
	return postgres(url, {
		max: 4,
		connection: {
			application_name: "repaint-devpanel",
			statement_timeout: STATEMENT_TIMEOUT_MS
		}
	});
}

/**
 * Gets the raw Postgres connection with full access, which the SQL console writes on.
 *
 * @returns The connection.
 */
export function sql(): postgres.Sql {
	connection ??= connect(getPanelEnvironment().databaseUrl);

	return connection;
}

/**
 * Gets the raw Postgres connection whose login can only read, which the SQL console runs queries
 * on until writing is unlocked.
 *
 * @returns The connection.
 */
export function readSql(): postgres.Sql {
	readConnection ??= connect(getPanelEnvironment().readDatabaseUrl);

	return readConnection;
}

/**
 * Gets the typed query builder, on the same connection.
 *
 * @returns The query builder.
 */
export function db(): Kysely<DB> {
	database ??= new Kysely<DB>({ dialect: new PostgresJSDialect({ postgres: sql() }) });

	return database;
}

/** Who did something in the panel. */
export interface Actor {
	readonly id: string | null;
	readonly name: string | null;
}

/**
 * Records something done in the panel, in the database and in the log. The log copy outlives
 * anything a SQL query could do to the table.
 *
 * @param actor Who did it.
 * @param action What was done, such as "sql" or "tier.set".
 * @param detail The query, or what changed.
 * @param ip The caller's address, when known.
 * @returns A promise that resolves once it's recorded.
 */
export async function audit(
	actor: Actor,
	action: string,
	detail: string,
	ip: string | null
): Promise<void> {
	log.info({ audit: true, actor: actor.id, action, detail, ip }, "Dev panel action.");

	await db()
		.insertInto("DevAuditEntry")
		.values({
			actor_id: actor.id,
			actor_name: actor.name,
			action,
			detail: detail.slice(0, 20_000),
			ip
		})
		.execute();
}
