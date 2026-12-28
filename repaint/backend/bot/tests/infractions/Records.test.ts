import { PermissionFlagsBits, Routes } from "@discordjs/core";
import { RequestMethod } from "@discordjs/rest";
import { GuildConfigSchema } from "@repaint/config";
import { InfractionAction, InfractionFlag } from "@repaint/database";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { GuildConfig } from "@config/GuildConfig.js";
import { AuditLog } from "@lib/AuditLog.js";
import { AutomaticInfractions } from "@lib/infractions/Automatic.js";
import { InfractionManager } from "@lib/infractions/Infractions.js";
import { InfractionActions } from "@lib/infractions/Management.js";
import { warn } from "@lib/infractions/Punishments.js";
import { BOT_ID, GUILD_ID, TestDiscord } from "../support/Discord.js";
import {
	HOOK_TIMEOUT_MS,
	TEST_DATABASE_URL,
	TestDatabase,
	createTestDatabase
} from "../support/Database.js";
import { testRuntime } from "../support/Runtime.js";

/** Another server, whose records must stay apart. */
const OTHER_GUILD_ID = "100000000000000002";

const TARGET_ID = "400000000000000001";
const MODERATOR_ID = "400000000000000002";
const HOUR_MS = 3_600_000;

let database: TestDatabase;

/**
 * Stores an infraction as a moderator would.
 *
 * @param data What differs from a plain warning in the test server.
 * @returns The stored infraction.
 */
function store(
	data: {
		readonly guildId?: string;
		readonly action?: InfractionAction;
		readonly flag?: InfractionFlag | null;
		readonly createdAt?: Date;
		readonly thresholdKey?: string;
	} = {}
) {
	return InfractionManager.storeInfraction({
		guild_id: data.guildId ?? GUILD_ID,
		target_id: TARGET_ID,
		executor_id: MODERATOR_ID,
		action: data.action ?? InfractionAction.Warn,
		reason: null,
		expires_at: null,
		flag: data.flag ?? null,
		threshold_key: data.thresholdKey ?? null,
		created_at: data.createdAt ?? new Date()
	});
}

/**
 * Settings with these thresholds.
 *
 * @param thresholds The thresholds, as the dashboard saves them.
 * @returns The settings.
 */
function withThresholds(...thresholds: Record<string, unknown>[]): GuildConfig {
	return new GuildConfig(GUILD_ID, GuildConfigSchema.parse({ infractions: { thresholds } }));
}

describe.skipIf(!TEST_DATABASE_URL)("infraction records", () => {
	beforeAll(async () => {
		database = await createTestDatabase();
		testRuntime.database = database.database;
	}, HOOK_TIMEOUT_MS);

	afterAll(async () => {
		await database?.close();
	}, HOOK_TIMEOUT_MS);

	beforeEach(async () => {
		await database.empty();
	});

	afterEach(async () => {
		await AuditLog.flush();
	});

	describe("IDs", () => {
		test("moderators acting at once still get distinct IDs, counting from 1", async () => {
			const stored = await Promise.all(Array.from({ length: 20 }, () => store()));

			expect(stored.map(infraction => infraction.id).toSorted((a, b) => a - b)).toEqual(
				Array.from({ length: 20 }, (_, index) => index + 1)
			);
		});

		test("each server has its own numbering", async () => {
			await store();
			await store();

			expect((await store({ guildId: OTHER_GUILD_ID })).id).toBe(1);
		});

		test("an audit log entry replayed by Discord is stored once", async () => {
			const native = {
				guild_id: GUILD_ID,
				target_id: TARGET_ID,
				executor_id: MODERATOR_ID,
				action: InfractionAction.Ban,
				reason: null,
				expires_at: null,
				flag: InfractionFlag.Native
			};

			expect(
				await InfractionManager.storeNativeInfraction("800000000000000001", native)
			).not.toBeNull();
			expect(
				await InfractionManager.storeNativeInfraction("800000000000000001", native)
			).toBeNull();
			expect(await InfractionManager.countTargetInfractions(GUILD_ID, TARGET_ID)).toBe(1);
		});
	});

	describe("one server can't touch another's records", () => {
		test("reading, editing and deleting by ID", async () => {
			const ours = await store();
			await store({ guildId: OTHER_GUILD_ID });

			expect(
				await InfractionManager.getGuildInfraction(OTHER_GUILD_ID, 99)
			).toBeUndefined();
			expect(
				(
					await InfractionManager.updateInfractionReason(
						OTHER_GUILD_ID,
						ours.id,
						"Edited"
					)
				)?.guild_id
			).toBe(OTHER_GUILD_ID);
			expect(
				(await InfractionManager.getGuildInfraction(GUILD_ID, ours.id))?.reason
			).toBeNull();

			await InfractionManager.deleteGuildInfractions(OTHER_GUILD_ID, [ours.id]);
			expect(await InfractionManager.getGuildInfraction(GUILD_ID, ours.id)).toBeDefined();
		});

		test("counting a member's history", async () => {
			await store();
			await store({ guildId: OTHER_GUILD_ID });
			await store({ guildId: OTHER_GUILD_ID });

			expect(await InfractionManager.countTargetInfractions(GUILD_ID, TARGET_ID)).toBe(1);
		});
	});

	test("a timed mute schedules its end; a warning doesn't", async () => {
		await store();
		await InfractionManager.storeInfraction({
			guild_id: GUILD_ID,
			target_id: TARGET_ID,
			executor_id: MODERATOR_ID,
			action: InfractionAction.Mute,
			reason: null,
			expires_at: new Date(Date.now() + HOUR_MS)
		});

		const jobs = await database.database
			.selectFrom("InfractionRemovalJob")
			.selectAll()
			.execute();
		expect(jobs).toMatchObject([
			{ infraction_id: 2, infraction_action: InfractionAction.Mute }
		]);
	});

	describe("thresholds", () => {
		const punishment = (choice: Record<string, unknown>) => ({
			type: "CreateInfractions",
			warn: null,
			mute: null,
			kick: null,
			ban: null,
			...choice
		});
		const THREE_WARNINGS_MUTE = {
			action: InfractionAction.Warn,
			count: 3,
			id: "mute",
			actions: [punishment({ mute: { reason: "Three warnings", duration: "1h" } })]
		};

		test("reached on the infraction that makes the count", async () => {
			const config = withThresholds(THREE_WARNINGS_MUTE);

			await store();
			expect(
				await AutomaticInfractions.checkInfractionThresholds(await store(), config)
			).toBeNull();

			const reached = await AutomaticInfractions.checkInfractionThresholds(
				await store(),
				config
			);
			expect(reached?.threshold.actions[0]).toMatchObject({ mute: { duration: "1h" } });
			expect(reached?.counted).toHaveLength(3);
		});

		test("only infractions inside the window count", async () => {
			const config = withThresholds({ ...THREE_WARNINGS_MUTE, time_window: HOUR_MS });

			await store({ createdAt: new Date(Date.now() - 2 * HOUR_MS) });
			await store();

			expect(
				await AutomaticInfractions.checkInfractionThresholds(await store(), config)
			).toBeNull();
		});

		test("automatic and manual infractions are counted apart", async () => {
			const config = withThresholds(THREE_WARNINGS_MUTE);

			await store({ flag: InfractionFlag.Automatic });
			await store({ flag: InfractionFlag.Automatic });

			expect(
				await AutomaticInfractions.checkInfractionThresholds(await store(), config)
			).toBeNull();
		});

		test("Discord's own bans and timeouts never count", async () => {
			const config = withThresholds({ ...THREE_WARNINGS_MUTE, count: 1 });

			expect(
				await AutomaticInfractions.checkInfractionThresholds(
					await store({ flag: InfractionFlag.Native }),
					config
				)
			).toBeNull();
		});

		test("the strongest threshold reached wins", async () => {
			const config = withThresholds(
				{ ...THREE_WARNINGS_MUTE, count: 2 },
				{
					...THREE_WARNINGS_MUTE,
					id: "ban",
					actions: [
						punishment({ ban: { reason: "Three warnings", duration: null } })
					]
				}
			);

			await store();
			await store();
			const reached = await AutomaticInfractions.checkInfractionThresholds(
				await store(),
				config
			);

			expect(reached?.threshold.actions[0]).toMatchObject({ ban: { duration: null } });
		});

		describe("applied by punishing", () => {
			let discord: TestDiscord;

			beforeEach(() => {
				discord = new TestDiscord();
				testRuntime.client = discord.client;
				discord.member({
					id: BOT_ID,
					bot: true,
					roles: [
						discord.role({
							position: 10,
							permissions: PermissionFlagsBits.ModerateMembers
						})
					]
				});
			});

			/**
			 * Warns a member some times, as a moderator would, and counts the mutes that followed.
			 *
			 * @param times How many warnings.
			 * @param config The server's settings.
			 * @returns The automatic mutes stored, and the timeouts sent to Discord.
			 */
			const warnTimes = async (times: number, config: GuildConfig) => {
				const moderator = discord.member({ roles: [discord.role({ position: 5 })] });
				const target = discord.member({ roles: [discord.role({ position: 1 })] });

				// Thresholds run after the moderator is answered; wait for each, as the next
				// warning comes later in practice.
				const thresholds = vi.spyOn(
					AutomaticInfractions,
					"processInfractionThresholds"
				);

				for (let count = 0; count < times; count++) {
					await warn({
						target,
						executor: moderator,
						reason: "Spam",
						expiration: null,
						config
					});
					await thresholds.mock.results.at(-1)?.value;
					await InfractionActions.waitForBackground(GUILD_ID, target.id);
				}

				thresholds.mockRestore();

				const mutes = await database.database
					.selectFrom("Infraction")
					.selectAll()
					.where("action", "=", InfractionAction.Mute)
					.execute();

				return {
					mutes,
					timeouts: discord.sent(
						RequestMethod.Patch,
						Routes.guildMember(GUILD_ID, target.id)
					)
				};
			};

			test("a third warning mutes the member", async () => {
				const { mutes, timeouts } = await warnTimes(
					3,
					withThresholds(THREE_WARNINGS_MUTE)
				);

				expect(timeouts).toHaveLength(1);
				expect(mutes).toMatchObject([{ flag: InfractionFlag.Automatic }]);
			});

			test("a fourth doesn't mute again, unless the server asks for repeats", async () => {
				expect(
					(await warnTimes(4, withThresholds(THREE_WARNINGS_MUTE))).timeouts
				).toHaveLength(1);

				await database.empty();
				expect(
					(
						await warnTimes(
							4,
							withThresholds({
								...THREE_WARNINGS_MUTE,
								repeat_punishment: true
							})
						)
					).timeouts
				).toHaveLength(2);
			});
		});
	});
});
