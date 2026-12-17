import { REST } from "@discordjs/rest";
import { type DB, normalizePostgresSslMode } from "@repaint/database";
import { config } from "dotenv";
import { Kysely } from "kysely";
import { PostgresJSDialect } from "kysely-postgres-js";
import postgres from "postgres";
import { z } from "zod";
import { type RheniumDatabase, importServers } from "./Import.js";

config({ path: new URL("../.env", import.meta.url), quiet: true });

/**
 * Nothing is saved unless MIGRATE_WRITE is true.
 */
const env = z
	.object({
		BOT_TOKEN: z.string().min(1),
		DATABASE_URL: z.string().min(1).transform(normalizePostgresSslMode),
		V1_DATABASE_URL: z.string().min(1),
		MIGRATE_WRITE: z.enum(["true", "false"]).default("false")
	})
	.parse(process.env);

const v1 = postgres(env.V1_DATABASE_URL, {
	// v1's data is never changed, whatever its login may do.
	connection: { default_transaction_read_only: true }
});
const repaint = postgres(env.DATABASE_URL);

try {
	const failed = await importServers({
		source: new Kysely<RheniumDatabase>({ dialect: new PostgresJSDialect({ postgres: v1 }) }),
		target: new Kysely<DB>({ dialect: new PostgresJSDialect({ postgres: repaint }) }),
		rest: new REST({ version: "10" }).setToken(env.BOT_TOKEN),
		shouldWrite: env.MIGRATE_WRITE === "true",
		print: line => console.log(line)
	});

	if (failed) process.exitCode = 1;
} finally {
	await Promise.all([v1.end(), repaint.end()]);
}
