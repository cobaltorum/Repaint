import { Routes } from "@discordjs/core";
import { RequestMethod } from "@discordjs/rest";
import { GuildConfigSchema } from "@repaint/config";
import { InfractionAction, InfractionFlag } from "@repaint/database";
import { Member } from "@repaint/discord-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { AuditLog } from "@lib/AuditLog.js";
import { InfractionManager } from "@lib/infractions/Infractions.js";
import { InfractionActions } from "@lib/infractions/Management.js";
import { processRemovalJobs } from "@lib/infractions/Punishments.js";
import { GUILD_ID, TestDiscord } from "../support/Discord.js";
import {
	HOOK_TIMEOUT_MS,
	TEST_DATABASE_URL,
	TestDatabase,
	createTestDatabase
} from "../support/Database.js";
import { testRuntime } from "../support/Runtime.js";

const MODERATOR_ID = "400000000000000002";

let database: TestDatabase;
let discord: TestDiscord;
let member: Member;

/**
 * Stores a punishment that ends at some time.
 *
 * @param action Mute or ban.
 * @param expiresAt When it ends.
 * @returns The stored infraction.
 */
function punish(action: InfractionAction, expiresAt: Date) {
	return InfractionManager.storeInfraction({
		guild_id: GUILD_ID,
		target_id: member.id,
		executor_id: MODERATOR_ID,
		action,
		reason: null,
		expires_at: expiresAt
	});
}

/**
 * Reads the infractions of one action.
 *
 * @param action The action.
 * @returns Them.
 */
function recorded(action: InfractionAction) {
	return database.database
		.selectFrom("Infraction")
		.selectAll()
		.where("action", "=", action)
		.execute();
}

describe.skipIf(!TEST_DATABASE_URL)("punishment expiry", () => {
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
		member = discord.member();

		// Settings are read through a Redis cache; here they come straight from the defaults.
		vi.spyOn(ConfigManager, "getGuildConfig").mockResolvedValue(
			new GuildConfig(GUILD_ID, GuildConfigSchema.parse({}))
		);
		vi.spyOn(InfractionActions, "logInfraction").mockResolvedValue(null);
		vi.spyOn(InfractionActions, "runCustomActions").mockResolvedValue(undefined);
	});

	afterEach(async () => {
		await InfractionActions.waitForBackground(GUILD_ID, member.id);
		await AuditLog.flush();
		vi.restoreAllMocks();
	});

	test("an expired mute is recorded, logged and runs the Unmute's actions", async () => {
		await punish(InfractionAction.Mute, new Date(Date.now() - 1_000));
		await processRemovalJobs();
		await InfractionActions.waitForBackground(GUILD_ID, member.id);

		expect(await recorded(InfractionAction.Unmute)).toMatchObject([
			{ flag: InfractionFlag.Automatic, reason: "Mute expired." }
		]);
		expect(InfractionActions.logInfraction).toHaveBeenCalledWith(
			"logging.unmute_done",
			expect.anything(),
			expect.anything()
		);
		expect(InfractionActions.runCustomActions).toHaveBeenCalledWith(
			expect.objectContaining({
				infraction: expect.objectContaining({ action: InfractionAction.Unmute })
			})
		);
		expect(
			await database.database.selectFrom("InfractionRemovalJob").selectAll().execute()
		).toEqual([]);
	});

	test("a mute that hasn't expired, or was replaced, records nothing", async () => {
		await punish(InfractionAction.Mute, new Date(Date.now() + 60_000));
		await processRemovalJobs();
		expect(await recorded(InfractionAction.Unmute)).toEqual([]);

		await database.empty();
		await punish(InfractionAction.Mute, new Date(Date.now() - 2_000));
		await punish(InfractionAction.Mute, new Date(Date.now() - 1_000));
		await processRemovalJobs();

		// Only the newer mute ends; the first was replaced by it.
		expect(await recorded(InfractionAction.Unmute)).toHaveLength(1);
	});

	test("a timeout Discord still holds waits for its end", async () => {
		const timeoutEnd = new Date(Date.now() + 60_000);
		member = discord.member({ id: member.id, timeoutUntil: timeoutEnd });

		await punish(InfractionAction.Mute, new Date(Date.now() - 1_000));
		await processRemovalJobs();

		expect(await recorded(InfractionAction.Unmute)).toEqual([]);
		const job = await database.database
			.selectFrom("InfractionRemovalJob")
			.selectAll()
			.executeTakeFirstOrThrow();
		expect(job.expires_at).toEqual(timeoutEnd);
	});

	test("an expired temporary ban is lifted, recorded, logged and runs the Unban's actions", async () => {
		const ban = await punish(InfractionAction.Ban, new Date(Date.now() - 1_000));
		await database.database
			.insertInto("InfractionRemovalJob")
			.values({
				guild_id: GUILD_ID,
				id: 1,
				target_id: member.id,
				expires_at: ban.expires_at!,
				infraction_id: ban.id,
				infraction_action: InfractionAction.Ban
			})
			.execute();

		await processRemovalJobs();
		await InfractionActions.waitForBackground(GUILD_ID, member.id);

		expect(
			discord.sent(RequestMethod.Delete, Routes.guildBan(GUILD_ID, member.id))
		).toHaveLength(1);
		expect(await recorded(InfractionAction.Unban)).toMatchObject([
			{ reason: "Temporary ban expired." }
		]);
		expect(InfractionActions.logInfraction).toHaveBeenCalledWith(
			"logging.unban_done",
			expect.anything(),
			expect.anything()
		);
	});
});
