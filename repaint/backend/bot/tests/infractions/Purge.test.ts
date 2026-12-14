import { PermissionFlagsBits, Routes } from "@discordjs/core";
import { RequestMethod } from "@discordjs/rest";
import { GuildConfigSchema } from "@repaint/config";
import { DiscordSnowflake } from "@sapphire/snowflake";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { GuildConfig } from "@config/GuildConfig.js";
import { AuditLog } from "@lib/AuditLog.js";
import { PunishmentPurge } from "@lib/infractions/PunishmentPurge.js";
import { purgeMessages } from "@lib/MessagePurge.js";
import { MessageManager } from "@lib/Messages.js";
import { Message } from "@lib/MessageStore.js";
import { BOT_ID, GUILD_ID, TestDiscord, discordError } from "../support/Discord.js";
import {
	HOOK_TIMEOUT_MS,
	TEST_DATABASE_URL,
	TestDatabase,
	createTestDatabase
} from "../support/Database.js";
import { testRuntime } from "../support/Runtime.js";

/** Who wrote the messages. */
const AUTHOR_ID = "400000000000000001";

/** Who purges them. */
const MODERATOR_ID = "400000000000000002";

/** What purging takes, in the channel. */
const PURGE_PERMISSIONS =
	PermissionFlagsBits.ViewChannel |
	PermissionFlagsBits.ReadMessageHistory |
	PermissionFlagsBits.ManageMessages;

const DAY_MS = 86_400_000;

let database: TestDatabase;
let discord: TestDiscord;
let channelId: string;
let stored: Message[];

/**
 * A message the store holds, sent some time ago.
 *
 * @param ageMs How long ago it was sent.
 * @returns The message.
 */
function message(ageMs = 60_000): Message {
	const created = new Date(Date.now() - ageMs);

	return {
		id: DiscordSnowflake.generate({ timestamp: created }).toString(),
		guild_id: GUILD_ID,
		author_id: AUTHOR_ID,
		author_bot: false,
		channel_id: channelId,
		sticker_id: null,
		created_at: created,
		reference_id: null,
		attachment_urls: [],
		embeds: [],
		components: [],
		content: "hello",
		deleted: false
	};
}

/**
 * Purges the author's messages.
 *
 * @param amount How many.
 * @param triggerMessageId The message replied to, which goes first.
 * @returns What was purged.
 */
function purge(amount: number, triggerMessageId: string | null = null) {
	return purgeMessages({
		guildId: GUILD_ID,
		channelId,
		authorId: AUTHOR_ID,
		triggerMessageId,
		amount,
		reason: "Test",
		actorId: MODERATOR_ID
	});
}

/**
 * Gets the IDs Discord was asked to delete, in order.
 *
 * @returns The IDs.
 */
function deletedIds(): string[] {
	return discord.requests.flatMap(request => {
		if (request.route === Routes.channelBulkDelete(channelId))
			return (request.body as { messages: string[] }).messages;

		return request.method === RequestMethod.Delete ? [request.route.split("/").at(-1)!] : [];
	});
}

describe.skipIf(!TEST_DATABASE_URL)("purging", () => {
	beforeAll(async () => {
		database = await createTestDatabase();
		testRuntime.database = database.database;
	}, HOOK_TIMEOUT_MS);

	afterAll(async () => {
		await database?.close();
	}, HOOK_TIMEOUT_MS);

	beforeEach(async () => {
		await database.empty("AuditEntry");

		discord = new TestDiscord();
		testRuntime.client = discord.client;
		channelId = discord.channel().id;
		stored = [];

		// The message store is its own service; these stand in for it.
		vi.spyOn(MessageManager, "findRecentByAuthor").mockImplementation(
			async (_guild, channel, author, limit) =>
				stored
					.filter(item => item.channel_id === channel && item.author_id === author)
					.toSorted((a, b) => b.created_at.getTime() - a.created_at.getTime())
					.slice(0, limit)
		);
		vi.spyOn(MessageManager, "get").mockImplementation(
			async (_guild, id) => stored.find(item => item.id === id) ?? null
		);
		vi.spyOn(MessageManager, "markDeleted").mockResolvedValue(undefined);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await AuditLog.flush();
	});

	describe("which messages", () => {
		test("the newest ones, up to the amount", async () => {
			const [oldest, middle, newest] = [message(3_000), message(2_000), message(1_000)];
			stored.push(oldest!, middle!, newest!);

			const result = await purge(2);

			expect(result.deleted).toBe(2);
			expect(deletedIds().toSorted()).toEqual([middle!.id, newest!.id].toSorted());
		});

		test("the replied message counts toward the amount and is always included", async () => {
			const replied = message(10_000);
			const recent = [message(3_000), message(2_000), message(1_000)];
			stored.push(replied, ...recent);

			const result = await purge(2, replied.id);

			expect(result.deleted).toBe(2);
			expect(deletedIds()).toContain(replied.id);
			expect(result.messages.map(item => item.id)).toContain(replied.id);
		});

		test("one message is deleted on its own, since bulk deletes need two", async () => {
			const only = message();
			stored.push(only);

			const result = await purge(5);

			expect(result.deleted).toBe(1);
			expect(
				discord.sent(RequestMethod.Delete, Routes.channelMessage(channelId, only.id))
			).toHaveLength(1);
		});

		test("Discord can't bulk delete messages older than two weeks, so they're left", async () => {
			const old = message(15 * DAY_MS);
			const recent = [message(2_000), message(1_000)];
			stored.push(old, ...recent);

			const result = await purge(3, old.id);

			expect(deletedIds()).not.toContain(old.id);
			expect(result.deleted).toBe(2);
		});

		test("nothing to purge sends nothing", async () => {
			const result = await purge(10);

			expect(result).toMatchObject({ deleted: 0, failed: 0 });
			expect(discord.requests).toEqual([]);
		});
	});

	describe("deleting", () => {
		test("a message already gone counts as deleted", async () => {
			const only = message();
			stored.push(only);
			discord.answer(
				RequestMethod.Delete,
				Routes.channelMessage(channelId, only.id),
				request => {
					throw discordError(request, 404, 10_008, "Unknown Message");
				}
			);

			expect(await purge(1)).toMatchObject({ deleted: 1, failed: 0 });
		});

		test("a refused delete counts as failed, and isn't marked deleted", async () => {
			const only = message();
			stored.push(only);
			discord.answer(
				RequestMethod.Delete,
				Routes.channelMessage(channelId, only.id),
				request => {
					throw discordError(request, 403, 50_013, "Missing Permissions");
				}
			);

			expect(await purge(1)).toMatchObject({ deleted: 0, failed: 1 });
			expect(MessageManager.markDeleted).not.toHaveBeenCalled();
		});

		test("deleted messages are marked deleted in the store and audited", async () => {
			stored.push(message(2_000), message(1_000));

			await purge(2);
			await AuditLog.flush();

			expect(MessageManager.markDeleted).toHaveBeenCalledWith(GUILD_ID, expect.any(Array));
			const audited = await database.database
				.selectFrom("AuditEntry")
				.selectAll()
				.where("guild_id", "=", GUILD_ID)
				.execute();
			expect(audited).toMatchObject([
				{ action: "messages_purged", actor_id: MODERATOR_ID }
			]);
		});
	});

	describe("with a punishment", () => {
		const settings = () => new GuildConfig(GUILD_ID, GuildConfigSchema.parse({}));

		/**
		 * Prepares a purge as a punishment command would.
		 *
		 * @param count The amount the moderator asked for.
		 * @param moderatorPermissions What the moderator may do.
		 * @returns The prepared purge.
		 */
		const prepare = (
			count: number | string | null,
			moderatorPermissions = PURGE_PERMISSIONS
		) =>
			PunishmentPurge.prepare({
				count,
				channelId,
				targetId: AUTHOR_ID,
				repliedId: null,
				executor: discord.member({
					id: MODERATOR_ID,
					roles: [discord.role({ position: 2, permissions: moderatorPermissions })]
				}),
				config: settings()
			});

		beforeEach(() => {
			discord.member({
				id: BOT_ID,
				bot: true,
				roles: [discord.role({ position: 10, permissions: PURGE_PERMISSIONS })]
			});
		});

		test("no amount means no purge", async () => {
			expect(await prepare(null)).toEqual({});
		});

		test.each([0, 101, "ten", 2.5])("refuses %s messages", async count => {
			const prepared = await prepare(count);

			expect(prepared.run).toBeUndefined();
			expect(prepared.refusal).toBeDefined();
		});

		test("the moderator needs Manage Messages in the channel", async () => {
			const prepared = await prepare(5, PermissionFlagsBits.ViewChannel);

			expect(prepared.run).toBeUndefined();
		});

		test("the bot needs Manage Messages in the channel", async () => {
			discord.member({
				id: BOT_ID,
				bot: true,
				roles: [
					discord.role({
						position: 10,
						permissions: PermissionFlagsBits.ViewChannel
					})
				]
			});

			expect((await prepare(5)).run).toBeUndefined();
		});

		test("a valid amount is accepted, up to 100", async () => {
			expect((await prepare(100)).run).toBeTypeOf("function");
			expect((await prepare("5")).run).toBeTypeOf("function");
		});
	});
});
