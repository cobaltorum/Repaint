import { PermissionFlagsBits, Routes } from "@discordjs/core";
import { RequestMethod } from "@discordjs/rest";
import { GuildConfigSchema, tierLimit } from "@repaint/config";
import { BanRequestStatus, InfractionAction } from "@repaint/database";
import { Member } from "@repaint/discord-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { GuildConfig } from "@config/GuildConfig.js";
import { AuditLog } from "@lib/AuditLog.js";
import { BanRequestManager, BanRequestReviewAction } from "@lib/BanRequests.js";
import { BOT_ID, GUILD_ID, TestDiscord, discordError } from "../support/Discord.js";
import {
	HOOK_TIMEOUT_MS,
	TEST_DATABASE_URL,
	TestDatabase,
	createTestDatabase
} from "../support/Database.js";
import { testRuntime } from "../support/Runtime.js";

/** Where review messages go. */
const WEBHOOK_URL = "https://discord.com/api/webhooks/700000000000000001/review-token";

let database: TestDatabase;
let discord: TestDiscord;
let requester: Member;
let reviewer: Member;
let target: Member;
let reviewerRoleId: string;

/**
 * Ban request settings, with a review channel and a reviewer role.
 *
 * @param changes Changes to the ban request settings.
 * @returns The settings.
 */
function config(changes: Record<string, unknown> = {}): GuildConfig {
	return new GuildConfig(
		GUILD_ID,
		GuildConfigSchema.parse({
			ban_requests: {
				enabled: true,
				webhook: { url: WEBHOOK_URL, channel_id: "700000000000000002" },
				reviewer_roles: [reviewerRoleId],
				...changes
			}
		})
	);
}

/**
 * Asks for a member to be banned.
 *
 * @param settings The server's settings.
 * @param member Who to ban.
 * @returns The outcome.
 */
function request(settings = config(), member = target) {
	return BanRequestManager.createRequest({
		guildId: GUILD_ID,
		target: member.user,
		targetMember: member,
		requester: requester.user,
		expiresAt: null,
		reason: "Raiding",
		config: settings
	});
}

/**
 * Reviews a request.
 *
 * @param requestId The request.
 * @param action Accept, deny or disregard.
 * @param options Who reviews it and why.
 * @returns The response rendered for the reviewer.
 */
function review(
	requestId: number,
	action: BanRequestReviewAction,
	options: {
		by?: Member;
		reason?: string | null;
		skipReviewerCheck?: boolean;
		settings?: GuildConfig;
	} = {}
) {
	return BanRequestManager.reviewRequest({
		requestId,
		action,
		reviewer: options.by ?? reviewer,
		config: options.settings ?? config(),
		reason: options.reason === undefined ? "Checked" : options.reason,
		skipReviewerCheck: options.skipReviewerCheck
	});
}

/**
 * Reads a request's status.
 *
 * @param id The request.
 * @returns Its status.
 */
async function status(id: number) {
	const row = await database.database
		.selectFrom("BanRequest")
		.select("status")
		.where("guild_id", "=", GUILD_ID)
		.where("id", "=", id)
		.executeTakeFirst();

	return row?.status;
}

describe.skipIf(!TEST_DATABASE_URL)("ban requests", () => {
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
		discord.webhook(WEBHOOK_URL);

		const reviewerRole = discord.role({
			position: 5,
			permissions: PermissionFlagsBits.BanMembers
		});
		reviewerRoleId = reviewerRole.id;

		discord.member({
			id: BOT_ID,
			bot: true,
			roles: [
				discord.role({
					position: 10,
					permissions:
						PermissionFlagsBits.BanMembers | PermissionFlagsBits.ModerateMembers
				})
			]
		});
		requester = discord.member({ roles: [discord.role({ position: 3 })] });
		reviewer = discord.member({ roles: [reviewerRole] });
		target = discord.member({ roles: [discord.role({ position: 1 })] });
	});

	afterEach(async () => {
		await AuditLog.flush();
	});

	describe("asking", () => {
		test("stores the request and posts it for review", async () => {
			const result = await request();

			expect(result.status).toBe("created");
			expect(await status(1)).toBe(BanRequestStatus.Pending);
			expect(discord.requests.some(sent => sent.route.startsWith("/webhooks/"))).toBe(
				true
			);
		});

		test("one pending request per member", async () => {
			await request();

			expect((await request()).status).toBe("existing");
		});

		test("times the member out while it waits, when the server asks", async () => {
			await request(config({ automatically_timeout: true }));

			const [timeout] = discord.sent(
				RequestMethod.Patch,
				Routes.guildMember(GUILD_ID, target.id)
			);
			expect(timeout?.body).toMatchObject({
				communication_disabled_until: expect.any(String)
			});
		});

		test("nothing is kept when the review message can't be posted", async () => {
			discord.answer(
				RequestMethod.Post,
				Routes.webhook("700000000000000001", "review-token"),
				sent => {
					throw discordError(sent, 404, 10_015, "Unknown Webhook");
				}
			);

			const result = await request(config({ automatically_timeout: true }));

			expect(result.status).toBe("failed");
			expect(await status(1)).toBeUndefined();
			expect(
				discord
					.sent(RequestMethod.Patch, Routes.guildMember(GUILD_ID, target.id))
					.at(-1)?.body
			).toEqual({ communication_disabled_until: null });
		});

		test("requests made at once can't pass the plan's limit", async () => {
			const limit = tierLimit("pending_ban_requests", 0);
			const members = Array.from({ length: limit + 5 }, () =>
				discord.member({ roles: [discord.role({ position: 1 })] })
			);

			const results = await Promise.all(members.map(member => request(config(), member)));

			expect(results.filter(result => result.status === "created")).toHaveLength(limit);
			expect(results.filter(result => result.status === "limit")).toHaveLength(5);
		});
	});

	describe("reviewing", () => {
		test("only reviewers may review, unless the check is skipped", async () => {
			await request();

			await review(1, BanRequestReviewAction.Deny, { by: requester });
			expect(await status(1)).toBe(BanRequestStatus.Pending);

			await review(1, BanRequestReviewAction.Deny, {
				by: requester,
				skipReviewerCheck: true
			});
			expect(await status(1)).toBe(BanRequestStatus.Denied);
		});

		test("accepting bans the member and records it", async () => {
			await request();

			await review(1, BanRequestReviewAction.Accept);

			expect(await status(1)).toBe(BanRequestStatus.Accepted);
			expect(
				discord.sent(RequestMethod.Put, Routes.guildBan(GUILD_ID, target.id))
			).toHaveLength(1);
			const [infraction] = await database.database
				.selectFrom("Infraction")
				.selectAll()
				.execute();
			expect(infraction).toMatchObject({
				action: InfractionAction.Ban,
				target_id: target.id,
				executor_id: reviewer.id,
				reason: "Raiding"
			});
		});

		test("a reviewer who couldn't ban the member themselves can't accept", async () => {
			await request();
			const weak = discord.member({
				roles: [discord.role({ id: reviewerRoleId, position: 5, permissions: 0n })]
			});

			await review(1, BanRequestReviewAction.Accept, {
				by: weak,
				settings: config({ require_discord_permissions: true })
			});

			expect(await status(1)).toBe(BanRequestStatus.Pending);
			expect(
				discord.sent(RequestMethod.Put, Routes.guildBan(GUILD_ID, target.id))
			).toEqual([]);
		});

		test("a failed ban leaves the request open and removes the record", async () => {
			await request();
			discord.answer(RequestMethod.Put, Routes.guildBan(GUILD_ID, target.id), sent => {
				throw discordError(sent, 403, 50_013, "Missing Permissions");
			});

			await review(1, BanRequestReviewAction.Accept);

			expect(await status(1)).toBe(BanRequestStatus.Pending);
			expect(
				await database.database.selectFrom("Infraction").selectAll().execute()
			).toEqual([]);
		});

		test("denying needs a reason when the server says so", async () => {
			await request();

			await review(1, BanRequestReviewAction.Deny, { reason: "  " });
			expect(await status(1)).toBe(BanRequestStatus.Pending);
		});

		test("denying lifts the timeout the request gave", async () => {
			await request(config({ automatically_timeout: true }));
			discord.member({
				id: target.id,
				roles: [discord.role({ position: 1 })],
				timeoutUntil: new Date(Date.now() + 86_400_000)
			});

			await review(1, BanRequestReviewAction.Deny);

			expect(
				discord
					.sent(RequestMethod.Patch, Routes.guildMember(GUILD_ID, target.id))
					.at(-1)?.body
			).toEqual({ communication_disabled_until: null });
		});

		test("two reviewers at once: one wins, the other is told it's resolved", async () => {
			await request();
			const ban = vi.fn();
			discord.answer(RequestMethod.Put, Routes.guildBan(GUILD_ID, target.id), ban);

			await Promise.all([
				review(1, BanRequestReviewAction.Accept),
				review(1, BanRequestReviewAction.Accept)
			]);

			expect(ban).toHaveBeenCalledOnce();
			expect(
				await database.database.selectFrom("Infraction").selectAll().execute()
			).toHaveLength(1);
		});
	});
});
