import { Routes } from "@discordjs/core";
import { RequestMethod } from "@discordjs/rest";
import { DashboardContext } from "@lib/Dashboard.js";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { GuildConfig } from "@config/GuildConfig.js";
import { GuildCommandManager } from "@handlers/Registration.js";
import { MigrationLock, getSavedPermissions, unlockServer } from "@lib/MigrationLock.js";
import { GuildConfigSchema } from "@repaint/config";
import { GUILD_ID, OWNER_ID, TestDiscord } from "./support/Discord.js";
import {
	HOOK_TIMEOUT_MS,
	TEST_DATABASE_URL,
	TestDatabase,
	createTestDatabase
} from "./support/Database.js";
import { testRuntime } from "./support/Runtime.js";

const APPLICATION_ID = "800000000000000001";
const OPEN_GUILD_ID = "100000000000000002";
const ROLE_ID = "200000000000000001";
const GONE_ROLE_ID = "200000000000000002";
const MEMBER_ID = "300000000000000009";
const QUICK_ID = "600000000000000001";
const PERMISSIONS_ROUTE = Routes.guildApplicationCommandsPermissions(APPLICATION_ID, GUILD_ID);

const OVERRIDES = [
	{ id: GUILD_ID, type: 1, permission: false },
	{ id: ROLE_ID, type: 1, permission: true },
	{ id: GONE_ROLE_ID, type: 1, permission: true }
];

let database: TestDatabase;
let discord: TestDiscord;

/**
 * The locked server, as its owner opens it on the dashboard.
 */
function context(): DashboardContext {
	return {
		guild: discord.client.state.guilds.peek(GUILD_ID)!,
		actor: OWNER_ID,
		config: new GuildConfig(
			GUILD_ID,
			GuildConfigSchema.parse({ quick_actions: { mutes: { enabled: true } } })
		),
		access: { allowed: true, canModerate: true, canManageAccess: true },
		expiresAt: Date.now() + 10_000
	};
}

describe.skipIf(!TEST_DATABASE_URL)("servers locked after moving from v1", () => {
	beforeAll(async () => {
		database = await createTestDatabase();
		testRuntime.database = database.database;
	}, HOOK_TIMEOUT_MS);

	afterAll(async () => {
		await database?.close();
	}, HOOK_TIMEOUT_MS);

	beforeEach(async () => {
		await database.empty();

		discord = new TestDiscord();
		testRuntime.client = discord.client;
		Object.defineProperty(discord.client, "applicationId", { value: APPLICATION_ID });
		discord.role({ id: ROLE_ID, position: 1 });
		discord.member({ id: OWNER_ID });
		discord.answer(RequestMethod.Get, PERMISSIONS_ROUTE, () => []);

		await database.database
			.insertInto("ServerMigration")
			.values([
				{
					guild_id: GUILD_ID,
					locked: true,
					permissions: [{ name: "quick", permissions: OVERRIDES }]
				},
				{ guild_id: OPEN_GUILD_ID, locked: false, permissions: [] }
			])
			.execute();
	});

	test("a locked server ignores events until Discord shows its permissions are set", async () => {
		await MigrationLock.load();

		expect(MigrationLock.ignores("messageCreate", [{ guildId: GUILD_ID }])).toBe(true);
		expect(MigrationLock.ignores("guildMemberRemove", [null, GUILD_ID, "1"])).toBe(true);
		expect(MigrationLock.ignores("messageCreate", [{ guildId: OPEN_GUILD_ID }])).toBe(false);
		expect(MigrationLock.isFromV1(OPEN_GUILD_ID)).toBe(true);
		expect(MigrationLock.isFromV1(ROLE_ID)).toBe(false);

		await expect(getSavedPermissions(context())).rejects.toThrow("still adding");

		vi.spyOn(GuildCommandManager, "commandId").mockReturnValue(QUICK_ID);
		const present = OVERRIDES.slice(0, 2);

		expect(await getSavedPermissions(context())).toEqual([
			{ id: QUICK_ID, name: "quick", permissions: present }
		]);

		await expect(unlockServer(context(), { shouldSkipSync: false })).rejects.toThrow("quick");
		expect(MigrationLock.isLocked(GUILD_ID)).toBe(true);

		discord.answer(RequestMethod.Get, PERMISSIONS_ROUTE, () => [
			{
				id: QUICK_ID,
				application_id: APPLICATION_ID,
				guild_id: GUILD_ID,
				permissions: present
			}
		]);

		await unlockServer(context(), { shouldSkipSync: false });
		expect(MigrationLock.isLocked(GUILD_ID)).toBe(false);

		await MigrationLock.load();
		expect(MigrationLock.isLocked(GUILD_ID)).toBe(false);
	});

	test("only someone who could sync can start without the permissions", async () => {
		await MigrationLock.load();
		discord.member({ id: MEMBER_ID });

		await expect(
			unlockServer({ ...context(), actor: MEMBER_ID }, { shouldSkipSync: true })
		).rejects.toThrow("Manage Server");
		expect(MigrationLock.isLocked(GUILD_ID)).toBe(true);

		await unlockServer(context(), { shouldSkipSync: true });
		await MigrationLock.load();
		expect(MigrationLock.isLocked(GUILD_ID)).toBe(false);
	});
});
