import { Routes } from "@discordjs/core";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import {
	HOOK_TIMEOUT_MS,
	TEST_DATABASE_URL,
	type TestDatabase,
	createTestDatabase
} from "../../backend/bot/tests/support/Database.js";
import { type RheniumDatabase, importServers } from "../src/Import.js";

const APPLICATION_ID = "800000000000000001";
const GUILD_ID = "100000000000000001";
const OPEN_GUILD_ID = "100000000000000002";
const ROLE_ID = "200000000000000001";
const SUBSCRIBER_ID = "300000000000000002";
const FORMER_SUBSCRIBER_ID = "300000000000000003";
const CHANNEL_ID = "400000000000000001";
const V1_QUICK_ID = "500000000000000001";

const OVERRIDES = [
	{ id: GUILD_ID, type: 1, permission: false },
	{ id: ROLE_ID, type: 1, permission: true }
];

/**
 * Discord's answers, by route.
 */
const ANSWERS: Readonly<Record<string, unknown>> = {
	[Routes.user()]: { id: "900000000000000001" },
	[Routes.currentApplication()]: { id: APPLICATION_ID },
	[Routes.applicationCommands(APPLICATION_ID)]: [
		{ id: V1_QUICK_ID, name: "quick" },
		{ id: "500000000000000002", name: "config" }
	],
	[Routes.userGuilds()]: [{ id: GUILD_ID }, { id: OPEN_GUILD_ID }],
	[Routes.guildApplicationCommandsPermissions(APPLICATION_ID, GUILD_ID)]: [
		{
			id: V1_QUICK_ID,
			application_id: APPLICATION_ID,
			guild_id: GUILD_ID,
			permissions: OVERRIDES
		}
	],
	[Routes.guildApplicationCommandsPermissions(APPLICATION_ID, OPEN_GUILD_ID)]: [],
	[Routes.guildMember(GUILD_ID, SUBSCRIBER_ID)]: { roles: [ROLE_ID] },
	[Routes.guildMember(GUILD_ID, FORMER_SUBSCRIBER_ID)]: { roles: [] }
};

/**
 * A server's v1 settings, with quick mutes and highlights on.
 */
const V1_CONFIG = {
	message_reports: {},
	ban_requests: {},
	highlights: {},
	quick_mutes: {},
	quick_purges: {},
	logging_webhooks: [
		{
			url: "https://discord.com/api/webhooks/700000000000000001/token",
			channel_id: CHANNEL_ID,
			events: ["QuickMuteExecuted", "QuickMuteResult"]
		}
	],
	permission_scopes: [{ role_id: ROLE_ID, allowed_permissions: ["UseHighlights"] }]
};

let database: TestDatabase;
let source: Kysely<RheniumDatabase>;

/**
 * Runs the migrator.
 */
async function migrate(shouldWrite: boolean): Promise<string[]> {
	const report: string[] = [];
	const failed = await importServers({
		source,
		target: database.database,
		rest: {
			get: async route => {
				if (!(route in ANSWERS)) throw new Error(`Unexpected request: ${route}`);
				return ANSWERS[route];
			}
		},
		shouldWrite,
		print: line => report.push(line)
	});

	expect(failed).toBe(0);

	return report;
}

describe.skipIf(!TEST_DATABASE_URL)("moving servers from v1", () => {
	beforeAll(async () => {
		database = await createTestDatabase();
		source = database.database.withSchema("v1") as unknown as Kysely<RheniumDatabase>;

		// v1's tables, as its own migrations make them.
		for (const statement of [
			`CREATE SCHEMA v1`,
			`CREATE TABLE v1."Guild" (id text PRIMARY KEY, config jsonb NOT NULL)`,
			`CREATE TABLE v1."Highlight" (user_id text, guild_id text, patterns text[] DEFAULT '{}', user_blacklist text[] DEFAULT '{}')`,
			`CREATE TABLE v1."HighlightChannelScoping" (user_id text, guild_id text, channel_id text, type int)`,
			`CREATE TABLE v1."QuickMute" (user_id text, guild_id text, reaction text, duration bigint, reason text, purge_amount int)`,
			`CREATE TABLE v1."QuickPurge" (user_id text, guild_id text, reaction text, purge_amount int)`,
			`CREATE TABLE v1."TemporaryBan" (guild_id text, target_id text, expires_at timestamp(3))`
		])
			await sql.raw(statement).execute(database.database);

		await source.insertInto("Guild").values({ id: GUILD_ID, config: V1_CONFIG }).execute();
		await source
			.insertInto("Highlight")
			.values(
				[SUBSCRIBER_ID, FORMER_SUBSCRIBER_ID].map(user_id => ({
					user_id,
					guild_id: GUILD_ID,
					patterns: ["cat", "("],
					user_blacklist: []
				}))
			)
			.execute();
		await source
			.insertInto("HighlightChannelScoping")
			.values({
				user_id: SUBSCRIBER_ID,
				guild_id: GUILD_ID,
				channel_id: CHANNEL_ID,
				type: 1
			})
			.execute();
		await source
			.insertInto("QuickMute")
			.values({
				user_id: SUBSCRIBER_ID,
				guild_id: GUILD_ID,
				reaction: "🔇",
				duration: "600000",
				reason: "Spam",
				purge_amount: 5
			})
			.execute();
		await sql
			.raw(
				`INSERT INTO v1."TemporaryBan" VALUES ('${GUILD_ID}', '1', '2999-01-01 12:00:00'), ('${GUILD_ID}', '2', '2020-01-01 12:00:00')`
			)
			.execute(database.database);
	}, HOOK_TIMEOUT_MS);

	afterAll(async () => {
		await database?.close();
	}, HOOK_TIMEOUT_MS);

	beforeEach(() => database.empty());

	test("a dry run saves nothing", async () => {
		expect(await migrate(false)).toContain(
			`${GUILD_ID}: locked, 1 highlights, 1 quick mutes, 0 quick purges, 1 temporary bans.`
		);
		expect(
			await database.database.selectFrom("ServerMigration").selectAll().execute()
		).toEqual([]);
		expect(await database.database.selectFrom("Config").selectAll().execute()).toEqual([]);
	});

	test("everything is saved once, and only a server with overrides is locked", async () => {
		await migrate(true);
		expect((await migrate(true)).at(-1)).toBe(
			"0 moved, 0 of them locked. 2 moved before. 0 failed."
		);

		const { database: db } = database;

		expect(
			await db
				.selectFrom("ServerMigration")
				.select(["guild_id", "locked", "permissions"])
				.orderBy("guild_id")
				.execute()
		).toEqual([
			{
				guild_id: GUILD_ID,
				locked: true,
				permissions: [{ name: "quick", permissions: OVERRIDES }]
			},
			{ guild_id: OPEN_GUILD_ID, locked: false, permissions: [] }
		]);
		expect(await db.selectFrom("Highlight").selectAll().execute()).toEqual([
			{
				user_id: SUBSCRIBER_ID,
				guild_id: GUILD_ID,
				patterns: ["\\b(?:cat)\\b"],
				user_blacklist: []
			}
		]);
		expect(await db.selectFrom("HighlightChannelScope").selectAll().execute()).toHaveLength(
			1
		);
		expect(await db.selectFrom("QuickMute").selectAll().execute()).toMatchObject([
			{ reaction: "🔇", duration_ms: "600000", purge_amount: 5 }
		]);
		expect(await db.selectFrom("InfractionRemovalJob").selectAll().execute()).toMatchObject([
			{ target_id: "1", infraction_id: 1, expires_at: new Date("2999-01-01T12:00:00Z") }
		]);
	});
});
