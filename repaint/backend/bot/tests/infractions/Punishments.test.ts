import { ChannelType, PermissionFlagsBits, Routes } from "@discordjs/core";
import { RequestMethod } from "@discordjs/rest";
import { GuildConfigSchema } from "@repaint/config";
import { InfractionAction } from "@repaint/database";
import { Member } from "@repaint/discord-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { GuildConfig } from "@config/GuildConfig.js";
import { AuditLog } from "@lib/AuditLog.js";
import { InfractionActions } from "@lib/infractions/Management.js";
import { ban, kick, mute, unban, unmute, warn } from "@lib/infractions/Punishments.js";
import { BOT_ID, GUILD_ID, OWNER_ID, TestDiscord, discordError } from "../support/Discord.js";
import {
	HOOK_TIMEOUT_MS,
	TEST_DATABASE_URL,
	TestDatabase,
	createTestDatabase
} from "../support/Database.js";
import { testRuntime } from "../support/Runtime.js";

/** The DM channel Discord opens with the target. */
const DM_CHANNEL_ID = "700000000000000001";

/** What the bot can do in the fixture server. */
const BOT_PERMISSIONS =
	PermissionFlagsBits.BanMembers |
	PermissionFlagsBits.KickMembers |
	PermissionFlagsBits.ModerateMembers;

let database: TestDatabase;
let discord: TestDiscord;
let moderator: Member;
let target: Member;
let settings: GuildConfig;
let rendered: string[];

/**
 * A server's settings, recording which response each punishment renders.
 *
 * @param infractions Changes to the infraction settings.
 * @returns The settings.
 */
function config(infractions: Record<string, unknown> = {}): GuildConfig {
	const created = new GuildConfig(
		GUILD_ID,
		GuildConfigSchema.parse({ infractions: { enforce_reason_on: [], ...infractions } })
	);
	const render = created.render.bind(created);

	vi.spyOn(created, "render").mockImplementation((key, variables) => {
		rendered.push(key);
		return render(key, variables);
	});

	return created;
}

/**
 * Reads the server's infractions.
 *
 * @returns Them, oldest first.
 */
function infractions() {
	return database.database
		.selectFrom("Infraction")
		.selectAll()
		.where("guild_id", "=", GUILD_ID)
		.orderBy("id")
		.execute();
}

/**
 * Waits for the DMs and logs a punishment sends after answering.
 *
 * @param member Who was punished.
 */
async function settled(member: { id: string } = target): Promise<void> {
	await InfractionActions.waitForBackground(GUILD_ID, member.id);
}

/**
 * Gets what the bot sent the target in DMs.
 *
 * @returns The DM requests.
 */
function dms() {
	return discord.sent(RequestMethod.Post, Routes.channelMessages(DM_CHANNEL_ID));
}

describe.skipIf(!TEST_DATABASE_URL)("punishments", () => {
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
		rendered = [];
		settings = config();

		discord.member({
			id: BOT_ID,
			bot: true,
			roles: [discord.role({ position: 10, permissions: BOT_PERMISSIONS })]
		});
		moderator = discord.member({ roles: [discord.role({ position: 5 })] });
		target = discord.member({ roles: [discord.role({ position: 1 })] });

		discord.answer(RequestMethod.Post, Routes.userChannels(), request => ({
			id: DM_CHANNEL_ID,
			type: ChannelType.DM,
			last_message_id: null,
			recipients: [
				{
					id: (request.body as { recipient_id: string }).recipient_id,
					username: "target",
					global_name: null,
					discriminator: "0",
					avatar: null
				}
			]
		}));
	});

	// The audit log writes in the background; it has to land before the tables are emptied.
	afterEach(async () => {
		await AuditLog.flush();
	});

	describe("warn", () => {
		test("records the warning and DMs the member", async () => {
			const result = await warn({
				target,
				executor: moderator,
				reason: "Spam",
				expiration: "1d",
				config: settings
			});
			await settled();

			expect(result.infraction).not.toBeNull();
			expect(rendered).toContain("warn.done");

			const [stored] = await infractions();
			expect(stored).toMatchObject({
				action: InfractionAction.Warn,
				target_id: target.id,
				executor_id: moderator.id,
				reason: "Spam"
			});
			expect(stored!.expires_at!.getTime() - Date.now()).toBeGreaterThan(23 * 3_600_000);
			expect(dms()).toHaveLength(1);
		});

		test("no DM when the server turned warning DMs off", async () => {
			settings = config({ notify_target_on: [] });

			await warn({
				target,
				executor: moderator,
				reason: null,
				expiration: null,
				config: settings
			});
			await settled();

			expect(dms()).toEqual([]);
		});

		test.each([
			["themselves", () => moderator, "warn.self"],
			[
				"the bot",
				() => discord.client.state.members.get(`${GUILD_ID}:${BOT_ID}`)!,
				"warn.bot"
			],
			[
				"someone above them",
				() => discord.member({ roles: [discord.role({ position: 9 })] }),
				"warn.hierarchy"
			],
			["the owner", () => discord.member({ id: OWNER_ID }), "warn.hierarchy"]
		])("a moderator can't warn %s", async (_, who, key) => {
			const result = await warn({
				target: who(),
				executor: moderator,
				reason: "No",
				expiration: null,
				config: settings
			});

			expect(result.infraction).toBeNull();
			expect(rendered).toEqual([key]);
			expect(await infractions()).toEqual([]);
		});

		test("an immune member can't be warned", async () => {
			const immune = discord.role({ position: 1 });
			settings = config({ immune_roles: { warn: [immune.id] } });

			const result = await warn({
				target: discord.member({ roles: [immune] }),
				executor: moderator,
				reason: null,
				expiration: null,
				config: settings
			});

			expect(result.infraction).toBeNull();
			expect(rendered).toEqual(["warn.immune"]);
		});

		test("a reason is required when the server says so", async () => {
			settings = config({ enforce_reason_on: [InfractionAction.Warn] });

			const result = await warn({
				target,
				executor: moderator,
				reason: null,
				expiration: null,
				config: settings
			});

			expect(result.infraction).toBeNull();
			expect(rendered).toEqual(["warn.reason_required"]);
		});

		test("a reason over 1,024 characters and a bad expiration are refused", async () => {
			const tooLong = await warn({
				target,
				executor: moderator,
				reason: "x".repeat(1_025),
				expiration: null,
				config: settings
			});
			const badExpiration = await warn({
				target,
				executor: moderator,
				reason: null,
				expiration: "soon",
				config: settings
			});

			expect([tooLong.infraction, badExpiration.infraction]).toEqual([null, null]);
			expect(rendered).toEqual(["warn.reason_too_long", "warn.invalid_expiration"]);
			expect(await infractions()).toEqual([]);
		});

		test("the server's default expiration applies when none is given", async () => {
			settings = config({ defaults: { warning_expiration: "7d" } });

			await warn({
				target,
				executor: moderator,
				reason: null,
				expiration: null,
				config: settings
			});

			const [stored] = await infractions();
			expect(stored!.expires_at!.getTime() - Date.now()).toBeGreaterThan(6 * 86_400_000);
		});

		test("a purge starts only once the warning stands, and the log waits for it", async () => {
			const purge = vi.fn(async () => []);

			await warn({
				target: discord.member({ roles: [discord.role({ position: 9 })] }),
				executor: moderator,
				reason: null,
				expiration: null,
				config: settings,
				purge
			});
			expect(purge).not.toHaveBeenCalled();

			await warn({
				target,
				executor: moderator,
				reason: null,
				expiration: null,
				config: settings,
				purge
			});
			expect(purge).toHaveBeenCalledOnce();
		});
	});

	describe("mute", () => {
		test("times the member out, records it and schedules its end", async () => {
			const result = await mute({
				target,
				executor: moderator,
				reason: "Spam",
				expiration: "10m",
				config: settings
			});

			expect(result.infraction).not.toBeNull();

			const [timeout] = discord.sent(
				RequestMethod.Patch,
				Routes.guildMember(GUILD_ID, target.id)
			);
			const until = new Date(
				(timeout!.body as { communication_disabled_until: string })
					.communication_disabled_until
			);
			expect(until.getTime() - Date.now()).toBeGreaterThan(9 * 60_000);
			expect(until.getTime() - Date.now()).toBeLessThanOrEqual(10 * 60_000);

			const jobs = await database.database
				.selectFrom("InfractionRemovalJob")
				.selectAll()
				.execute();
			expect(jobs).toMatchObject([
				{ target_id: target.id, infraction_action: InfractionAction.Mute }
			]);
		});

		test("a mute needs a length, and Discord's limits are kept", async () => {
			for (const expiration of [null, "30s", "29d", "permanent"])
				expect(
					(
						await mute({
							target,
							executor: moderator,
							reason: null,
							expiration,
							config: settings
						})
					).infraction
				).toBeNull();

			expect(rendered).toEqual([
				"mute.expiration_required",
				"mute.invalid_expiration",
				"mute.invalid_expiration",
				"mute.invalid_expiration"
			]);
			expect(
				discord.requests.filter(request => request.method !== RequestMethod.Get)
			).toEqual([]);
		});

		test("administrators can't be muted, since Discord ignores their timeouts", async () => {
			const admin = discord.member({
				roles: [
					discord.role({
						position: 1,
						permissions: PermissionFlagsBits.Administrator
					})
				]
			});

			const result = await mute({
				target: admin,
				executor: moderator,
				reason: null,
				expiration: "10m",
				config: settings
			});

			expect(result.infraction).toBeNull();
			expect(rendered).toEqual(["mute.admin"]);
		});

		test("the record is removed when Discord refuses the timeout", async () => {
			discord.answer(
				RequestMethod.Patch,
				Routes.guildMember(GUILD_ID, target.id),
				request => {
					throw discordError(request, 403, 50_013, "Missing Permissions");
				}
			);

			const result = await mute({
				target,
				executor: moderator,
				reason: null,
				expiration: "10m",
				config: settings
			});

			expect(result.infraction).toBeNull();
			expect(rendered).toEqual(["mute.failed"]);
			await vi.waitFor(async () => expect(await infractions()).toEqual([]));
		});
	});

	describe("kick", () => {
		test("DMs the member before removing them, then records it", async () => {
			const result = await kick({
				target,
				executor: moderator,
				reason: "Bye",
				config: settings
			});

			expect(result.infraction).not.toBeNull();

			const sent = discord.requests.map(request => `${request.method} ${request.route}`);
			const dm = sent.indexOf(`POST ${Routes.channelMessages(DM_CHANNEL_ID)}`);
			const removal = sent.indexOf(`DELETE ${Routes.guildMember(GUILD_ID, target.id)}`);

			expect(dm).toBeGreaterThanOrEqual(0);
			expect(removal).toBeGreaterThan(dm);
			expect(await infractions()).toMatchObject([{ action: InfractionAction.Kick }]);
		});

		test("the bot needs Kick Members and a role above the member", async () => {
			discord.member({
				id: BOT_ID,
				bot: true,
				roles: [
					discord.role({ position: 10, permissions: PermissionFlagsBits.BanMembers })
				]
			});
			await kick({ target, executor: moderator, reason: null, config: settings });

			discord.member({
				id: BOT_ID,
				bot: true,
				roles: [discord.role({ position: 0, permissions: BOT_PERMISSIONS })]
			});
			await kick({ target, executor: moderator, reason: null, config: settings });

			expect(rendered).toEqual(["kick.bot_permission", "kick.bot_hierarchy"]);
			expect(await infractions()).toEqual([]);
		});
	});

	describe("ban", () => {
		test("bans someone who isn't in the server, without a DM", async () => {
			const stranger = discord.client.state.users.upsert("600000000000000001", {
				id: "600000000000000001",
				username: "stranger",
				global_name: null,
				discriminator: "0",
				avatar: null
			});

			const result = await ban({
				target: stranger,
				executor: moderator,
				reason: "Raid",
				expiration: null,
				config: settings
			});

			expect(result.infraction).not.toBeNull();
			expect(
				discord.sent(RequestMethod.Put, Routes.guildBan(GUILD_ID, stranger.id))
			).toHaveLength(1);
			expect(dms()).toEqual([]);
		});

		test("a temporary ban schedules its end, a permanent one doesn't", async () => {
			await ban({
				target,
				executor: moderator,
				reason: null,
				expiration: "7d",
				config: settings
			});

			const other = discord.member({ roles: [discord.role({ position: 1 })] });
			await ban({
				target: other,
				executor: moderator,
				reason: null,
				expiration: null,
				config: settings
			});

			const jobs = await database.database
				.selectFrom("InfractionRemovalJob")
				.select(["target_id", "infraction_action"])
				.execute();
			expect(jobs).toEqual([
				{ target_id: target.id, infraction_action: InfractionAction.Ban }
			]);
		});

		test("someone already banned isn't banned again", async () => {
			discord.answer(RequestMethod.Get, Routes.guildBan(GUILD_ID, target.id), () => ({
				reason: null,
				user: {
					id: target.id,
					username: "t",
					global_name: null,
					discriminator: "0",
					avatar: null
				}
			}));

			const result = await ban({
				target,
				executor: moderator,
				reason: null,
				expiration: null,
				config: settings
			});

			expect(result.infraction).toBeNull();
			expect(rendered).toEqual(["ban.already_banned"]);
			expect(
				discord.sent(RequestMethod.Put, Routes.guildBan(GUILD_ID, target.id))
			).toEqual([]);
		});

		test("the record is removed when Discord refuses the ban", async () => {
			discord.answer(RequestMethod.Put, Routes.guildBan(GUILD_ID, target.id), request => {
				throw discordError(request, 403, 50_013, "Missing Permissions");
			});

			const result = await ban({
				target,
				executor: moderator,
				reason: null,
				expiration: null,
				config: settings
			});

			expect(result.infraction).toBeNull();
			expect(rendered).toContain("ban.failed");
			await vi.waitFor(async () => expect(await infractions()).toEqual([]));
		});
	});

	describe("undoing punishments", () => {
		test("unban lifts a ban and records it, and refuses someone not banned", async () => {
			const user = await discord.client.fetchUser(target.id);

			await unban({ target: user, executor: moderator, reason: null, config: settings });
			expect(rendered).toEqual(["unban.not_banned"]);

			discord.answer(RequestMethod.Get, Routes.guildBan(GUILD_ID, target.id), () => ({
				reason: null,
				user: {
					id: target.id,
					username: "t",
					global_name: null,
					discriminator: "0",
					avatar: null
				}
			}));
			const result = await unban({
				target: user,
				executor: moderator,
				reason: null,
				config: settings
			});

			expect(result.infraction).not.toBeNull();
			expect(
				discord.sent(RequestMethod.Delete, Routes.guildBan(GUILD_ID, target.id))
			).toHaveLength(1);
			expect(await infractions()).toMatchObject([{ action: InfractionAction.Unban }]);
		});

		test("unmute ends a timeout, and refuses someone not timed out", async () => {
			await unmute({ target, executor: moderator, reason: null, config: settings });
			expect(rendered).toEqual(["unmute.not_muted"]);

			const muted = discord.member({
				roles: [discord.role({ position: 1 })],
				timeoutUntil: new Date(Date.now() + 60_000)
			});
			const result = await unmute({
				target: muted,
				executor: moderator,
				reason: null,
				config: settings
			});

			expect(result.infraction).not.toBeNull();

			const [request] = discord.sent(
				RequestMethod.Patch,
				Routes.guildMember(GUILD_ID, muted.id)
			);
			expect(request!.body).toMatchObject({ communication_disabled_until: null });
		});
	});

	test("each server counts its infractions from 1", async () => {
		await warn({
			target,
			executor: moderator,
			reason: null,
			expiration: null,
			config: settings
		});
		await database.database
			.insertInto("Infraction")
			.values({
				guild_id: "100000000000000002",
				id: 7,
				target_id: target.id,
				executor_id: moderator.id,
				action: InfractionAction.Warn,
				created_at: new Date()
			})
			.execute();
		await warn({
			target,
			executor: moderator,
			reason: null,
			expiration: null,
			config: settings
		});

		expect((await infractions()).map(infraction => infraction.id)).toEqual([1, 2]);
	});
});
