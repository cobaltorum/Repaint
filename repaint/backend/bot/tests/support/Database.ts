import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DB } from "@repaint/database";
import { Kysely } from "kysely";
import { PostgresJSDialect } from "kysely-postgres-js";
import postgres from "postgres";

/**
 * The PostgreSQL server database tests run against. Only TEST_DATABASE_URL is read, never
 * DATABASE_URL: point it at a server where the user may create databases, such as a throwaway
 * one. Each test file creates a database of its own there and drops it afterwards.
 */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

if (!TEST_DATABASE_URL)
	console.warn(
		"Skipping the database tests: set TEST_DATABASE_URL to a PostgreSQL server where databases can be created."
	);

/**
 * How long creating or dropping a test database may take. A busy machine needs far longer than
 * the test runner's default.
 */
export const HOOK_TIMEOUT_MS = 120_000;

/**
 * A database of a test file's own, built from the migrations.
 */
export interface TestDatabase {
	/** The database. */
	readonly database: Kysely<DB>;

	/**
	 * Opens another connection to it, as another bot worker would have.
	 *
	 * @returns The connection.
	 */
	connect(): Kysely<DB>;

	/**
	 * Empties tables, and every table that refers to them.
	 *
	 * @param tables The tables, or every table when none are named.
	 * @returns A promise that resolves once they're empty.
	 */
	empty(...tables: readonly (keyof DB)[]): Promise<void>;

	/**
	 * Closes every connection and drops the database.
	 *
	 * @returns A promise that resolves once it's dropped.
	 */
	close(): Promise<void>;
}

/**
 * Reads the migrations, oldest first, so tests build the database the way a deploy does.
 *
 * @returns The statements.
 */
function schemaStatements(): string {
	const folder = fileURLToPath(
		new URL("../../../../../packages/database/prisma/migrations", import.meta.url)
	);

	return readdirSync(folder, { withFileTypes: true })
		.filter(entry => entry.isDirectory())
		.map(entry => entry.name)
		.sort()
		.map(name => readFileSync(join(folder, name, "migration.sql"), "utf8"))
		.join("\n");
}

/**
 * Creates a database on the test server and applies every migration to it.
 *
 * @returns The database.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
	const adminUrl = TEST_DATABASE_URL;
	if (!adminUrl) throw new Error("Set TEST_DATABASE_URL to run database tests.");

	const name = `repaint_test_${randomUUID().replaceAll("-", "")}`;
	const admin = postgres(adminUrl, { max: 1, onnotice: () => undefined });

	await admin.unsafe(`CREATE DATABASE ${name}`);

	const url = new URL(adminUrl);
	url.pathname = `/${name}`;

	const connections: postgres.Sql[] = [];
	const connect = (): Kysely<DB> => {
		const connection = postgres(url.href, { onnotice: () => undefined });
		connections.push(connection);

		return new Kysely<DB>({ dialect: new PostgresJSDialect({ postgres: connection }) });
	};
	const database = connect();
	const sql = connections[0]!;

	// A fresh database already has the public schema the script would create.
	await sql.unsafe(schemaStatements().replace('CREATE SCHEMA IF NOT EXISTS "public";', ""));

	return {
		database,
		connect,
		empty: async (...tables) => {
			const names = tables.length
				? tables
				: (
						await sql<{ tablename: string }[]>`
							SELECT tablename FROM pg_tables WHERE schemaname = 'public'
						`
					).map(row => row.tablename);

			await sql.unsafe(`TRUNCATE ${names.map(table => `"${table}"`).join(", ")} CASCADE`);
		},
		close: async () => {
			await Promise.all(connections.map(connection => connection.end()));
			await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
			await admin.end();
		}
	};
}
