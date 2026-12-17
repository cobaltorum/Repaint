import { Routes } from "@discordjs/core";
import { RequestMethod } from "@discordjs/rest";
import { GuildConfigSchema } from "@repaint/config";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { GuildCommandManager } from "@handlers/Registration.js";
import Ping from "@root/commands/Ping.js";
import Warn from "@root/commands/Warn.js";
import { BOT_ID, GUILD_ID, TestDiscord } from "../support/Discord.js";
import {
	HOOK_TIMEOUT_MS,
	TEST_DATABASE_URL,
	TestDatabase,
	createTestDatabase
} from "../support/Database.js";
import { runtimeModule, testRuntime } from "../support/Runtime.js";

const APPLICATION_ID = "800000000000000001";
const ROUTE = Routes.applicationGuildCommands(APPLICATION_ID, GUILD_ID);
const GLOBAL_ROUTE = Routes.applicationCommands(APPLICATION_ID);

let database: TestDatabase;
let discord: TestDiscord;

/**
 * Saves settings and registers the server's commands, without the queue's wait.
 *
 * @param overrides The server's command settings.
 */
async function register(overrides: Record<string, unknown>): Promise<void> {
	const config = new GuildConfig(GUILD_ID, GuildConfigSchema.parse({ commands: { overrides } }));

	vi.spyOn(ConfigManager, "getGuildConfig").mockResolvedValue(config);
	await GuildCommandManager["_register"](GUILD_ID);
}

/**
 * The names sent with each registration, oldest first.
 */
function registrations(): string[][] {
	return discord
		.sent(RequestMethod.Put, ROUTE)
		.map(request => (request.body as { name: string }[]).map(command => command.name));
}

/**
 * Forgets what was registered, as a restart does.
 */
function restart(): void {
	GuildCommandManager["_deployments"].clear();
}

describe.skipIf(!TEST_DATABASE_URL)("registering a server's commands", () => {
	beforeAll(async () => {
		database = await createTestDatabase();
		testRuntime.database = database.database;
	}, HOOK_TIMEOUT_MS);

	afterAll(async () => {
		await database?.close();
	}, HOOK_TIMEOUT_MS);

	beforeEach(async () => {
		await database.empty();
		restart();

		discord = new TestDiscord();
		testRuntime.client = discord.client;
		Object.defineProperty(discord.client, "applicationId", { value: APPLICATION_ID });
		discord.member({ id: BOT_ID, bot: true });

		for (const command of [new Warn(), new Ping()])
			runtimeModule.commandRegistry.set(command.name, command);

		discord.answer(RequestMethod.Put, ROUTE, request =>
			(request.body as { name: string }[]).map((command, index) => ({
				...command,
				id: `60000000000000000${index}`,
				application_id: APPLICATION_ID,
				guild_id: GUILD_ID,
				version: "1"
			}))
		);
		discord.answer(RequestMethod.Put, GLOBAL_ROUTE, () => []);
		discord.answer(RequestMethod.Get, GLOBAL_ROUTE, () => []);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		runtimeModule.commandRegistry.clear();
	});

	test("sends only the commands that are on, without fields only global ones take", async () => {
		await register({});
		await register({ warn: { enabled: true } });

		expect(registrations()).toEqual([["ping"], ["ping", "warn"]]);
		expect(GuildCommandManager.commandId(GUILD_ID, "warn")).toBe("600000000000000001");

		for (const { body } of discord.sent(RequestMethod.Put, ROUTE))
			for (const command of body as object[]) {
				expect(command).not.toHaveProperty("contexts");
				expect(command).not.toHaveProperty("integration_types");
			}
	});

	test("unchanged commands send nothing, even after a restart", async () => {
		await register({});
		await register({});
		restart();
		await register({});
		await GuildCommandManager.load(GUILD_ID);

		expect(registrations()).toHaveLength(1);
		expect(GuildCommandManager.commandId(GUILD_ID, "ping")).toBe("600000000000000000");
	});

	test("joining again after leaving registers unchanged commands again", async () => {
		await register({});
		discord.client.state.members.upsert(`${GUILD_ID}:${BOT_ID}`, {
			user: {
				id: BOT_ID,
				username: "bot",
				global_name: null,
				discriminator: "0",
				avatar: null
			},
			roles: [],
			joined_at: new Date(Date.now() + 60_000).toISOString(),
			flags: 0,
			deaf: false,
			mute: false,
			guild_id: GUILD_ID
		});
		await register({});

		expect(registrations()).toHaveLength(2);
	});

	test("the global commands are removed once", async () => {
		await GuildCommandManager["_removeGlobalCommands"]();
		await GuildCommandManager["_removeGlobalCommands"]();

		expect(discord.sent(RequestMethod.Put, GLOBAL_ROUTE).map(sent => sent.body)).toEqual([
			[]
		]);
	});

	test("v1's global commands stay until the migrator saved their permissions", async () => {
		discord.answer(RequestMethod.Get, GLOBAL_ROUTE, () => [
			{
				id: "600000000000000001",
				application_id: APPLICATION_ID,
				name: "config",
				description: "Configure the bot.",
				type: 1,
				version: "1",
				default_member_permissions: null
			}
		]);

		await expect(GuildCommandManager["_removeGlobalCommands"]()).rejects.toThrow("migrator");
		expect(discord.sent(RequestMethod.Put, GLOBAL_ROUTE)).toHaveLength(0);

		await database.database
			.insertInto("ServerMigration")
			.values({ guild_id: GUILD_ID, permissions: [], locked: false })
			.execute();
		await GuildCommandManager["_removeGlobalCommands"]();
		expect(discord.sent(RequestMethod.Put, GLOBAL_ROUTE)).toHaveLength(1);
	});
});
