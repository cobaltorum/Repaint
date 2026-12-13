import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { InfractionAction, InfractionFlag } from "@repaint/database";
import {
	GUILD_A,
	HOOK_TIMEOUT_MS,
	MEMBER_ID,
	MODERATOR_ID,
	TEST_DATABASE_URL,
	createHarness,
	type Harness
} from "../detection/Harness.js";

/** What the expiry job logged and ran, by response key and action. */
const logged: string[] = [];
const ran: string[] = [];
/** When the fake member's timeout ends, or null when they have none. */
let timeoutEnd: Date | null = null;

describe.skipIf(!TEST_DATABASE_URL)("punishment expiry", () => {
	let harness: Harness;
	let processRemovalJobs: () => Promise<void>;
	let flushAuditLog: () => Promise<void>;
	let storeInfraction: (typeof import("@lib/infractions/Infractions.js"))["InfractionManager"]["storeInfraction"];

	beforeAll(async () => {
		harness = await createHarness();

		const fakeUser = (id: string, bot = false) => ({
			id,
			username: "someone",
			displayName: "Someone",
			discriminator: "0",
			tag: "someone",
			bot,
			createdAt: new Date(0),
			createdTimestamp: 0,
			toString: () => `<@${id}>`,
			displayAvatarURL: () => "https://cdn.discordapp.com/embed/avatars/0.png",
			displayBannerURL: () => null
		});
		const client = {
			user: fakeUser("900000000000000001", true),
			state: { guilds: new Map([[GUILD_A, {}]]) },
			fetchGuildMember: async (guildId: string, id: string) => ({
				guildId,
				id,
				user: fakeUser(id),
				displayName: "Someone",
				nickname: null,
				joinedAt: null,
				premiumSince: null,
				highestRole: null,
				roles: [],
				communicationDisabledUntil: timeoutEnd,
				displayAvatarURL: () => "https://cdn.discordapp.com/embed/avatars/0.png",
				displayBannerURL: () => null
			}),
			fetchUser: async (id: string) => fakeUser(id),
			unbanGuildMember: async () => undefined
		};

		// The bot's live connections and settings are replaced; only the database is real.
		void mock.module("@root/Env.js", () => ({ env: {} }));
		const log = {
			error: console.error,
			warn: console.error,
			info: () => {},
			debug: () => {}
		};
		void mock.module("@root/Runtime.js", () => ({ client, database: harness.database, log }));
		void mock.module("@config/ConfigManager.js", () => ({
			ConfigManager: { getGuildConfig: async () => ({ id: GUILD_A }) }
		}));
		void mock.module("@lib/infractions/Management.js", () => ({
			InfractionActions: {
				runInBackground: (_guildId: string, _targetId: string, run: () => unknown) =>
					run(),
				logInfraction: async (key: string) => void logged.push(key),
				runCustomActions: async ({ infraction }: { infraction: { action: string } }) =>
					void ran.push(infraction.action)
			}
		}));

		({ processRemovalJobs } = await import("@lib/infractions/Punishments.js"));
		const { AuditLog } = await import("@lib/AuditLog.js");
		flushAuditLog = () => AuditLog.flush();
		storeInfraction = (await import("@lib/infractions/Infractions.js")).InfractionManager
			.storeInfraction;
	}, HOOK_TIMEOUT_MS);

	beforeEach(async () => {
		await harness.reset();
		await harness.database.deleteFrom("InfractionRemovalJob").execute();
		await harness.database.deleteFrom("Infraction").execute();
		// The ID counters were just reset, so the records counted from them go too.
		await harness.database.deleteFrom("AuditEntry").execute();
		logged.length = 0;
		ran.length = 0;
		timeoutEnd = null;
	});

	// The audit log writes in the background, and closing first would leave it waiting forever.
	afterAll(async () => {
		await flushAuditLog?.();
		await harness?.close();
	}, HOOK_TIMEOUT_MS);

	const mute = (expiresAt: Date) =>
		storeInfraction({
			guild_id: GUILD_A,
			target_id: MEMBER_ID,
			executor_id: MODERATOR_ID,
			action: InfractionAction.Mute,
			reason: null,
			expires_at: expiresAt
		});

	const unmutes = () =>
		harness.database
			.selectFrom("Infraction")
			.selectAll()
			.where("action", "=", InfractionAction.Unmute)
			.execute();

	test("an expired mute is recorded, logged and runs the Unmute's actions", async () => {
		await mute(new Date(Date.now() - 1_000));
		await processRemovalJobs();

		expect(await unmutes()).toMatchObject([
			{ flag: InfractionFlag.Automatic, reason: "Mute expired." }
		]);
		expect(logged).toEqual(["logging.unmute_done"]);
		expect(ran).toEqual([InfractionAction.Unmute]);
		expect(
			await harness.database.selectFrom("InfractionRemovalJob").selectAll().execute()
		).toEqual([]);
	});

	test("a mute that hasn't expired, or was replaced, records nothing", async () => {
		await mute(new Date(Date.now() + 60_000));
		await processRemovalJobs();
		expect(await unmutes()).toEqual([]);

		await harness.database.deleteFrom("Infraction").execute();
		await mute(new Date(Date.now() - 2_000));
		await mute(new Date(Date.now() - 1_000));
		await processRemovalJobs();
		// Only the newer mute ends; the first was replaced by it.
		expect(await unmutes()).toHaveLength(1);
	});

	test("a timeout Discord still holds waits for its end", async () => {
		timeoutEnd = new Date(Date.now() + 60_000);
		await mute(new Date(Date.now() - 1_000));
		await processRemovalJobs();

		expect(await unmutes()).toEqual([]);
		expect(
			(
				await harness.database
					.selectFrom("InfractionRemovalJob")
					.selectAll()
					.executeTakeFirstOrThrow()
			).expires_at
		).toEqual(timeoutEnd);
	});

	test("an expired temporary ban is lifted, recorded, logged and runs the Unban's actions", async () => {
		const ban = await storeInfraction({
			guild_id: GUILD_A,
			target_id: MEMBER_ID,
			executor_id: MODERATOR_ID,
			action: InfractionAction.Ban,
			reason: null,
			expires_at: new Date(Date.now() - 1_000)
		});

		await harness.database
			.insertInto("InfractionRemovalJob")
			.values({
				guild_id: GUILD_A,
				id: 1,
				target_id: MEMBER_ID,
				expires_at: ban.expires_at!,
				infraction_id: ban.id,
				infraction_action: InfractionAction.Ban
			})
			.execute();
		await processRemovalJobs();

		expect(
			await harness.database
				.selectFrom("Infraction")
				.select(["action", "reason"])
				.where("action", "=", InfractionAction.Unban)
				.execute()
		).toEqual([{ action: InfractionAction.Unban, reason: "Temporary ban expired." }]);
		expect(logged).toEqual(["logging.unban_done"]);
		expect(ran).toEqual([InfractionAction.Unban]);
	});
});
