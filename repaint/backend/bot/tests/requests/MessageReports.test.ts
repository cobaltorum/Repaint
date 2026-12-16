import { GuildConfigSchema, tierLimit } from "@repaint/config";
import { MessageReportStatus } from "@repaint/database";
import { GuildMessage, Member } from "@repaint/discord-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { GuildConfig } from "@config/GuildConfig.js";
import { AuditLog } from "@lib/AuditLog.js";
import { DetectionManager } from "@lib/detection/managers/DetectionManager.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";
import { GUILD_ID, TestDiscord } from "../support/Discord.js";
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
let channelId: string;
let author: Member;
let reporter: Member;

/**
 * Report settings, with a review channel.
 *
 * @param changes Changes to the report settings.
 * @returns The settings.
 */
function config(changes: Record<string, unknown> = {}): GuildConfig {
	return new GuildConfig(
		GUILD_ID,
		GuildConfigSchema.parse({
			message_reports: {
				enabled: true,
				webhook: { url: WEBHOOK_URL, channel_id: "700000000000000002" },
				enforce_report_reason: false,
				...changes
			}
		})
	);
}

/**
 * A message by the author.
 *
 * @returns The message.
 */
function rude(): GuildMessage {
	return discord.message({ authorId: author.id, channelId, content: "rude" });
}

/**
 * Reports a message.
 *
 * @param message The message.
 * @param by Who reports it.
 * @param settings The server's settings.
 * @returns The response rendered for the reporter.
 */
function report(message: GuildMessage, by = reporter, settings = config()) {
	return MessageReportManager.submitReport({
		reporter: by,
		message,
		reason: null,
		config: settings
	});
}

/**
 * Reads the server's reports.
 *
 * @returns Them, oldest first.
 */
function reports() {
	return database.database
		.selectFrom("MessageReport")
		.selectAll()
		.where("guild_id", "=", GUILD_ID)
		.orderBy("id")
		.execute();
}

describe.skipIf(!TEST_DATABASE_URL)("message reports", () => {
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
		channelId = discord.channel().id;
		author = discord.member();
		reporter = discord.member();

		// Detection has its own tests; here it's enough that it's told.
		vi.spyOn(DetectionManager, "reportFiled").mockResolvedValue(undefined);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await AuditLog.flush();
	});

	describe("who can report what", () => {
		test("nothing can be reported until the server sets a review channel", async () => {
			await report(rude(), reporter, config({ webhook: null }));

			expect(await reports()).toEqual([]);
		});

		test("not your own message", async () => {
			await report(rude(), author);

			expect(await reports()).toEqual([]);
		});

		test("not a message by someone with an immune role", async () => {
			const immune = discord.role({ position: 1 });
			author = discord.member({ id: author.id, roles: [immune] });

			await report(rude(), reporter, config({ immune_roles: [immune.id] }));

			expect(await reports()).toEqual([]);
		});

		test("not while the reporter is blocked from reporting", async () => {
			await report(rude(), reporter, config({ blacklisted_users: [reporter.id] }));

			expect(await reports()).toEqual([]);
		});

		test("a reason is required when the server says so", async () => {
			await report(rude(), reporter, config({ enforce_report_reason: true }));

			expect(await reports()).toEqual([]);
		});
	});

	describe("filing", () => {
		test("stores the report, posts it for review and tells detection once", async () => {
			const message = rude();

			await report(message);

			expect(await reports()).toMatchObject([
				{
					id: 1,
					message_id: message.id,
					author_id: author.id,
					reported_by: reporter.id,
					status: MessageReportStatus.Pending
				}
			]);
			expect(discord.requests.some(sent => sent.route.startsWith("/webhooks/"))).toBe(
				true
			);
			expect(DetectionManager.reportFiled).toHaveBeenCalledOnce();
		});

		test("more reporters join the open report instead of filing new ones", async () => {
			const message = rude();
			const second = discord.member();

			await report(message);
			await report(message, second);
			await report(message, second);

			const [only, ...rest] = await reports();
			expect(rest).toEqual([]);
			expect(only?.additional_reporters).toEqual([second.id]);
			expect(DetectionManager.reportFiled).toHaveBeenCalledOnce();
		});

		test("reporters at once on the same message file one report", async () => {
			const message = rude();
			const reporters = Array.from({ length: 6 }, () => discord.member());

			await Promise.all(reporters.map(member => report(message, member)));

			const [only, ...rest] = await reports();
			expect(rest).toEqual([]);
			expect(only?.additional_reporters).toHaveLength(5);
		});

		test("reports at once can't pass the plan's limit", async () => {
			const limit = tierLimit("open_message_reports", 0);
			const messages = Array.from({ length: limit + 3 }, () => rude());

			await Promise.all(messages.map(message => report(message)));

			expect(await reports()).toHaveLength(limit);
		});
	});
});
