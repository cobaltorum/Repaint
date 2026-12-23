import { Collection } from "@discordjs/collection";
import { DB } from "@repaint/database";
import { Client } from "@repaint/discord-core";
import { Kysely } from "kysely";
import pino from "pino";
import type { Command } from "@handlers/Commands.js";

/**
 * What a test connects the bot to. The bot's own Runtime module opens Redis, PostgreSQL and
 * Discord connections when it loads, so tests replace it with this, and each test sets the parts
 * it uses.
 */
export const testRuntime: {
	client: Client | null;
	database: Kysely<DB> | null;
} = { client: null, database: null };

/**
 * Gets the test's database.
 *
 * @returns The database.
 */
function currentDatabase(): Kysely<DB> {
	if (!testRuntime.database) throw new Error("This test didn't set testRuntime.database.");
	return testRuntime.database;
}

/**
 * The database as the bot sees it. Some of the bot keeps it from when it loads, before a test has
 * made its database, so this forwards each use to the database the test set.
 */
const database = new Proxy({} as Kysely<DB>, {
	get: (_, key) => {
		const current = currentDatabase();
		const value: unknown = Reflect.get(current, key, current);

		return typeof value === "function" ? value.bind(current) : value;
	}
});

/**
 * Stands in for the bot's Runtime module. Reading a part a test didn't set fails loudly, so a test
 * can't reach a real service by accident.
 */
export const runtimeModule = {
	get client(): Client {
		if (!testRuntime.client) throw new Error("This test didn't set testRuntime.client.");
		return testRuntime.client;
	},
	database,
	log: pino({ enabled: false }),
	commandRegistry: new Collection<string, Command>(),
	automod: null,
	r2: null,
	shardIds: [0],
	dashboardRedis: null,
	plugins: null,
	hideWebhookTokens: (text: string) => text
};
