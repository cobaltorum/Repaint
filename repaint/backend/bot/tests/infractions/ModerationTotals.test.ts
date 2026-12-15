import { GuildConfigSchema } from "@repaint/config";
import { AuditActorType, InfractionAction, ModerationSource } from "@repaint/database";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";
import {
	AuditEvent,
	AuditLog,
	BY_REPAINT,
	byModerator,
	deletedInfractionEvent,
	infractionEvent
} from "@lib/AuditLog.js";
import { deleteModerationDays } from "@lib/ModerationTotals.js";
import { periodOf, readModerationFigures } from "@lib/Statistics.js";
import { utcDayOf } from "@lib/detection/Totals.js";
import { GUILD_ID } from "../support/Discord.js";
import {
	HOOK_TIMEOUT_MS,
	TEST_DATABASE_URL,
	TestDatabase,
	createTestDatabase
} from "../support/Database.js";
import { testRuntime } from "../support/Runtime.js";

const OTHER_GUILD_ID = "100000000000000002";
const MODERATOR_ID = "400000000000000002";
const OTHER_MODERATOR_ID = "400000000000000003";

const PUNISHMENT = {
	id: 1,
	guild_id: GUILD_ID,
	target_id: "400000000000000001",
	action: InfractionAction.Warn,
	reason: "Spam",
	expires_at: null
};

let database: TestDatabase;

/** Has every server keep its daily figures for some days. */
function keepDays(days: number): void {
	vi.spyOn(ConfigManager, "getGuildConfig").mockImplementation(
		async guildId =>
			new GuildConfig(
				guildId,
				GuildConfigSchema.parse({ detection: { statistics_days: days } })
			)
	);
}

/** Records events and waits until they're counted. */
async function record(...events: AuditEvent[]): Promise<void> {
	for (const event of events) AuditLog.record(event);

	await AuditLog.flush();
}

const figures = (guildId = GUILD_ID) =>
	readModerationFigures(database.database, guildId, periodOf(new Date(), 7));

describe.skipIf(!TEST_DATABASE_URL)("daily moderation totals", () => {
	beforeAll(async () => {
		database = await createTestDatabase();
		testRuntime.database = database.database;
	}, HOOK_TIMEOUT_MS);

	afterAll(async () => {
		await database?.close();
	}, HOOK_TIMEOUT_MS);

	beforeEach(async () => {
		await database.empty();
		keepDays(365);
	});

	test.each(Object.values(InfractionAction))("a %s counts for its moderator", async action => {
		await record(infractionEvent({ ...PUNISHMENT, action }, byModerator(MODERATOR_ID)));

		expect(await figures()).toEqual([
			{
				userId: MODERATOR_ID,
				source: ModerationSource.Moderator,
				counts: { [action.toLowerCase()]: 1 }
			}
		]);
	});

	test.each([
		"report_resolved",
		"report_disregarded",
		"ban_request_accepted",
		"ban_request_denied",
		"ban_request_disregarded"
	] as const)("%s counts for who decided it", async action => {
		await record({ guildId: GUILD_ID, action, actor: byModerator(MODERATOR_ID) });

		expect(await figures()).toMatchObject([
			{ userId: MODERATOR_ID, counts: { [action]: 1 } }
		]);
	});

	test("counts add up, within one write and across them", async () => {
		const warning = infractionEvent(PUNISHMENT, byModerator(MODERATOR_ID));

		await record(warning, warning);
		await record(warning);

		expect(await figures()).toMatchObject([{ counts: { warn: 3 } }]);
	});

	test("deleting an infraction counts for who deleted it, and lowers nothing", async () => {
		await record(
			infractionEvent(PUNISHMENT, byModerator(MODERATOR_ID)),
			deletedInfractionEvent(PUNISHMENT, byModerator(OTHER_MODERATOR_ID), false, null),
			{
				guildId: GUILD_ID,
				action: "infractions_cleared",
				actor: byModerator(OTHER_MODERATOR_ID),
				count: 4
			}
		);

		expect(await figures()).toMatchObject([
			{ userId: OTHER_MODERATOR_ID, counts: { infraction_deleted: 5 } },
			{ userId: MODERATOR_ID, counts: { warn: 1 } }
		]);
	});

	test("automatic actions count together, apart from what's done in Discord", async () => {
		await record(
			infractionEvent(PUNISHMENT, BY_REPAINT),
			infractionEvent(PUNISHMENT, { type: AuditActorType.Flow, id: "main" }),
			// Another bot, seen in Discord's audit log.
			infractionEvent(PUNISHMENT, {
				type: AuditActorType.Moderator,
				id: "900000000000000002",
				source: ModerationSource.Automatic
			}),
			infractionEvent(PUNISHMENT, {
				type: AuditActorType.Moderator,
				id: MODERATOR_ID,
				source: ModerationSource.Native
			})
		);

		expect(await figures()).toEqual([
			{ userId: null, source: ModerationSource.Automatic, counts: { warn: 3 } },
			{ userId: MODERATOR_ID, source: ModerationSource.Native, counts: { warn: 1 } }
		]);
	});

	test("other actions aren't counted, and servers stay apart", async () => {
		await record(
			{
				guildId: GUILD_ID,
				action: "channel_locked",
				actor: byModerator(MODERATOR_ID)
			},
			infractionEvent(
				{ ...PUNISHMENT, guild_id: OTHER_GUILD_ID },
				byModerator(MODERATOR_ID)
			)
		);

		expect(await figures()).toEqual([]);
		expect(await figures(OTHER_GUILD_ID)).toHaveLength(1);
	});

	test("a server that keeps no daily figures isn't counted, but is still audited", async () => {
		keepDays(0);
		await record(infractionEvent(PUNISHMENT, byModerator(MODERATOR_ID)));

		expect(await figures()).toEqual([]);
		expect(
			await database.database.selectFrom("AuditEntry").selectAll().execute()
		).toHaveLength(1);
	});

	test("only days inside the period are read, and older ones can be deleted", async () => {
		const row = {
			guild_id: GUILD_ID,
			moderator_id: MODERATOR_ID,
			action: "warn",
			source: ModerationSource.Moderator,
			count: 1
		};
		const { days } = periodOf(new Date(), 8);

		await database.database
			.insertInto("ModerationDay")
			.values([
				{ ...row, day: days[0]! },
				{ ...row, day: days[1]! },
				{ ...row, day: days[1]!, guild_id: OTHER_GUILD_ID }
			])
			.execute();

		expect(await figures()).toMatchObject([{ counts: { warn: 1 } }]);
		expect(
			await deleteModerationDays(database.database, GUILD_ID, utcDayOf(new Date()))
		).toBe(2);
		expect(await figures(OTHER_GUILD_ID)).toHaveLength(1);
	});
});
