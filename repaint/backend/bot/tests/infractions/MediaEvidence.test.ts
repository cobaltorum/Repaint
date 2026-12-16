import { ComponentType, MessageFlags, Routes } from "@discordjs/core";
import { RequestMethod } from "@discordjs/rest";
import { GuildConfigSchema, type RawGuildConfig } from "@repaint/config";
import { MEDIA_EVIDENCE_WARNING } from "@repaint/dashboard-contracts";
import { EvidenceKind, type Infraction, InfractionAction } from "@repaint/database";
import type { Attachment, Member } from "@repaint/discord-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { InfractionManager } from "@lib/infractions/Infractions.js";
import { EvidenceManager } from "@lib/infractions/Evidence.js";
import { InfractionActions } from "@lib/infractions/Management.js";
import { DownloadedFile, MediaEvidence } from "@lib/infractions/MediaEvidence.js";
import { EvidenceFiles, MediaUpload, selectFiles } from "@lib/infractions/MediaUpload.js";
import { ModerationManager } from "@lib/infractions/Punishments.js";
import { recordMediaAcceptance } from "@lib/Settings.js";
import { GUILD_ID, OWNER_ID, TestDiscord, discordError } from "../support/Discord.js";
import {
	HOOK_TIMEOUT_MS,
	TEST_DATABASE_URL,
	TestDatabase,
	createTestDatabase
} from "../support/Database.js";
import { testRuntime } from "../support/Runtime.js";

const CHANNEL_ID = "700000000000000003";
const WEBHOOK_ID = "800000000000000001";
const OTHER_WEBHOOK_ID = "800000000000000002";
const MEGABYTE = 1_048_576;

type MediaSettings = RawGuildConfig["infractions"]["media_evidence"];

/** A message in the pretend evidence channel. */
interface StoredMessage {
	content?: string | null;
	flags: number;
	components: unknown[];
	attachments: { id: string; filename: string; content_type: string }[];
}

let database: TestDatabase;
let discord: TestDiscord;
let moderator: Member;
let target: Member;
let channel: Map<string, StoredMessage>;
let nextId: bigint;

/**
 * A server's settings with media evidence on.
 *
 * @param changes Changes to its settings.
 * @param webhookId The evidence webhook.
 * @returns The settings.
 */
function config(changes: Partial<MediaSettings> = {}, webhookId = WEBHOOK_ID): GuildConfig {
	return new GuildConfig(
		GUILD_ID,
		GuildConfigSchema.parse({
			infractions: {
				enforce_reason_on: [],
				notify_target_on: [],
				media_evidence: {
					enabled: true,
					webhook: {
						channel_id: CHANNEL_ID,
						url: `https://discord.com/api/webhooks/${webhookId}/token`
					},
					acceptance: { version: 1, user_id: OWNER_ID, accepted_at: 1 },
					...changes
				}
			}
		})
	);
}

/** Makes the settings what the bot reads for the server. */
function use(settings: GuildConfig): GuildConfig {
	vi.spyOn(ConfigManager, "getGuildConfig").mockResolvedValue(settings);
	return settings;
}

/** An attachment on a message. */
function attachment(name: string, size = 10): Attachment {
	return {
		id: name,
		filename: name,
		contentType: "image/png",
		size,
		url: `https://cdn.discordapp.com/attachments/1/2/${name}`
	} as Attachment;
}

/** Files ready to post. */
function files(...names: string[]): DownloadedFile[] {
	return names.map(name => ({ name, contentType: "image/png", data: Buffer.from(name) }));
}

/** Stores an infraction. */
function infraction(): Promise<Infraction> {
	return InfractionManager.storeInfraction({
		action: InfractionAction.Warn,
		reason: null,
		guild_id: GUILD_ID,
		target_id: target.id,
		executor_id: moderator.id,
		expires_at: null
	});
}

/** Posts files for an infraction. */
function post(to: Infraction, settings: GuildConfig, ...names: string[]) {
	return MediaEvidence.post({
		infraction: to,
		files: files(...names),
		authorId: moderator.id,
		config: settings
	});
}

/** Reads an infraction's evidence. */
function evidence(of: Infraction) {
	return EvidenceManager.list(of);
}

/** The names of the files on each message in the channel. */
function shown(): string[][] {
	return [...channel.values()].map(message => message.attachments.map(file => file.filename));
}

/** Answers requests about a webhook's messages as Discord would. */
function serveWebhook(id: string): void {
	const read = (messageId: string) => {
		const message = channel.get(messageId);

		return (
			message && {
				id: messageId,
				channel_id: CHANNEL_ID,
				author: {
					id,
					username: "Repaint",
					discriminator: "0",
					avatar: null,
					bot: true
				},
				content: "",
				timestamp: "2026-01-01T00:00:00.000Z",
				edited_timestamp: null,
				tts: false,
				mention_everyone: false,
				mentions: [],
				mention_roles: [],
				embeds: [],
				pinned: false,
				type: 0,
				...message,
				attachments: message.attachments.map(file => ({
					...file,
					size: 1,
					url: "https://cdn.discordapp.com/x",
					proxy_url: "https://media.discordapp.net/x"
				}))
			}
		);
	};
	const upload = (uploaded: readonly { name: string }[] = []) =>
		uploaded.map(file => ({
			id: String(nextId++),
			filename: file.name,
			content_type: "image/png"
		}));

	discord.answer(RequestMethod.Post, Routes.webhook(id, "token"), request => {
		const messageId = String(nextId++);
		const body = request.body as Partial<StoredMessage>;
		const route = Routes.webhookMessage(id, "token", messageId);

		channel.set(messageId, {
			content: body.content ?? "",
			flags: body.flags ?? 0,
			components: body.components ?? [],
			attachments: upload(request.files)
		});

		discord.answer(RequestMethod.Get, route, missing => {
			if (!channel.has(messageId))
				throw discordError(missing, 404, 10_008, "Unknown Message");
			return read(messageId);
		});
		discord.answer(RequestMethod.Patch, route, edit => {
			const message = channel.get(messageId)!;
			const change = edit.body as StoredMessage;
			const kept = new Set(change.attachments.map(file => file.id));

			if (change.content !== undefined) message.content = change.content;
			message.components = change.components;
			message.attachments = [
				...message.attachments.filter(file => kept.has(file.id)),
				...upload(edit.files)
			];
			return read(messageId);
		});
		for (const gone of [route, Routes.channelMessage(CHANNEL_ID, messageId)])
			discord.answer(RequestMethod.Delete, gone, () => void channel.delete(messageId));

		return read(messageId);
	});
}

describe("which files are saved", () => {
	const none: EvidenceFiles = {
		attached: [],
		replied: [],
		isAutomatic: true,
		isWanted: false,
		isUnwanted: false,
		isDeliberate: false
	};
	const attached = [attachment("attached.png")];
	const replied = [attachment("replied.png")];
	const both = { ...none, attached, replied };
	const off = config({ save_replied_files: false });

	test("attached files always are, and replied ones when the setting says so", () => {
		expect(selectFiles(both, false, config())).toEqual([...attached, ...replied]);
		expect(selectFiles(both, false, off)).toEqual(attached);
	});

	test("replied files aren't when someone else wrote the message", () => {
		expect(selectFiles({ ...both, isAutomatic: false }, false, config())).toEqual(attached);
	});

	test("the flags override the setting, and can't be used together", () => {
		const wanted = { ...both, isAutomatic: false, isWanted: true };

		expect(selectFiles(wanted, false, off)).toEqual([...attached, ...replied]);
		expect(selectFiles({ ...both, isUnwanted: true }, false, config())).toEqual(attached);
		expect(selectFiles({ ...wanted, isUnwanted: true }, false, config())).toBe("conflict");
	});

	test("a server that saves none refuses files only when they're meant as evidence", () => {
		const disabled = config({ enabled: false });

		expect(selectFiles(both, false, disabled)).toEqual([]);
		expect(selectFiles(both, true, disabled)).toBe("disabled");
		expect(selectFiles({ ...both, isDeliberate: true }, false, disabled)).toBe("disabled");
		expect(selectFiles({ ...none, isWanted: true }, false, disabled)).toBe("disabled");
	});

	test("nothing is saved until the warning is accepted and a channel picked", () => {
		expect(selectFiles(both, false, config({ acceptance: null }))).toEqual([]);
		expect(selectFiles(both, false, config({ webhook: null }))).toEqual([]);
	});
});

describe("accepting the warning", () => {
	const { version } = MEDIA_EVIDENCE_WARNING;
	const saved = (media: object) =>
		GuildConfigSchema.parse({ infractions: { media_evidence: media } });

	test("records who saved it and when, whatever the dashboard sent", () => {
		const next = saved({
			enabled: true,
			acceptance: { version, user_id: "someone else", accepted_at: 5 }
		});

		recordMediaAcceptance(next, saved({}), OWNER_ID);

		const { acceptance } = next.infractions.media_evidence;
		expect(acceptance).toMatchObject({ version, user_id: OWNER_ID });
		expect(acceptance!.accepted_at).toBeGreaterThan(5);
	});

	test("turning it on without accepting is refused", () => {
		expect(() =>
			recordMediaAcceptance(saved({ enabled: true }), saved({}), OWNER_ID)
		).toThrow(/Accept the warning/);
	});

	test("a saved acceptance can't be changed or removed", () => {
		const acceptance = { version, user_id: OWNER_ID, accepted_at: 5 };
		const next = saved({ enabled: true });

		recordMediaAcceptance(next, saved({ enabled: true, acceptance }), "1");

		expect(next.infractions.media_evidence.acceptance).toEqual(acceptance);
	});
});

describe.skipIf(!TEST_DATABASE_URL)("the evidence channel", () => {
	beforeAll(async () => {
		database = await createTestDatabase();
		testRuntime.database = database.database;
	}, HOOK_TIMEOUT_MS);

	afterAll(async () => {
		await database?.close();
	}, HOOK_TIMEOUT_MS);

	beforeEach(async () => {
		await database.empty("Infraction", "EvidenceMessage");

		discord = new TestDiscord();
		testRuntime.client = discord.client;
		moderator = discord.member({ id: OWNER_ID });
		target = discord.member();
		channel = new Map();
		nextId = 600_000_000_000_000_000n;
		serveWebhook(WEBHOOK_ID);
		serveWebhook(OTHER_WEBHOOK_ID);
		vi.stubGlobal("fetch", async (url: string) =>
			url.includes("gone") ? new Response(null, { status: 404 }) : new Response("data")
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	test("files become one piece of evidence linking to their message", async () => {
		const given = await infraction();
		await post(given, use(config()), "a.png", "b.png");

		const [messageId, message] = [...channel.entries()][0]!;
		const stored = await evidence(given);

		expect(stored).toHaveLength(1);
		expect(stored[0]).toMatchObject({
			kind: EvidenceKind.Media,
			message_id: messageId,
			content: `https://discord.com/channels/${GUILD_ID}/${CHANNEL_ID}/${messageId}`,
			attachment_ids: message.attachments.map(file => file.id)
		});
		expect(message.flags & MessageFlags.IsComponentsV2).toBeFalsy();
		expect(message.content).toContain(`Evidence stored for infraction \`#${given.id}\``);

		await post(given, use(config()), "c.png");
		expect(message.content).toContain("Evidence stored for infraction");
	});

	test("a server's own message made of components names every file", async () => {
		const settings = config();
		const component = { type: ComponentType.TextDisplay, content: "Custom" };
		vi.spyOn(settings, "render").mockReturnValue({
			status: "ready",
			type: "normal",
			body: { flags: MessageFlags.IsComponentsV2, components: [component] }
		} as unknown as ReturnType<GuildConfig["render"]>);
		const given = await infraction();

		await post(given, use(settings), "a.png");
		await post(given, settings, "b.pdf");

		const [message] = [...channel.values()];
		expect(message!.flags & MessageFlags.IsComponentsV2).toBeTruthy();
		expect(message!.attachments).toHaveLength(2);
		// Discord hides files a message of components doesn't name.
		for (const file of message!.attachments)
			expect(JSON.stringify(message!.components)).toContain(
				`attachment://${file.filename}`
			);
	});

	test("more files join the message, keeping the ones there", async () => {
		const given = await infraction();
		const settings = use(config());

		await post(given, settings, "a.png");
		await post(given, settings, "a.png");

		expect(shown()).toEqual([["SPOILER_a.png", "SPOILER_a-2.png"]]);
		expect(await evidence(given)).toHaveLength(2);
	});

	test("a full message is followed by a new one", async () => {
		const given = await infraction();
		const names = Array.from({ length: 12 }, (_, index) => `${index}.png`);

		await post(given, use(config({ spoiler: false })), ...names);

		expect(shown().map(list => list.length)).toEqual([10, 2]);
	});

	test("a deleted message or a changed webhook starts a new one", async () => {
		const given = await infraction();

		await post(given, use(config()), "a.png");
		channel.clear();
		await post(given, use(config()), "b.png");
		await post(given, use(config({}, OTHER_WEBHOOK_ID)), "c.png");

		expect(shown()).toEqual([["SPOILER_b.png"], ["SPOILER_c.png"]]);
	});

	test("two uploads at once lose nothing", async () => {
		const given = await infraction();
		const settings = use(config());

		await Promise.all([post(given, settings, "a.png"), post(given, settings, "b.png")]);

		expect(shown()).toEqual([["SPOILER_a.png", "SPOILER_b.png"]]);
		expect(await evidence(given)).toHaveLength(2);
	});

	test("deleting one piece drops only its files, and the last one the message", async () => {
		const given = await infraction();
		const settings = use(config());
		await post(given, settings, "a.png");
		await post(given, settings, "b.png");
		const [first, second] = await evidence(given);

		for (const [item, left] of [
			[first!, [["SPOILER_b.png"]]],
			[second!, []]
		] as const) {
			await database.database
				.deleteFrom("InfractionEvidence")
				.where("id", "=", item.id)
				.execute();
			await MediaEvidence.settle(GUILD_ID, [given.id]);

			expect(shown()).toEqual(left);
		}

		expect(
			await database.database.selectFrom("EvidenceMessage").selectAll().execute()
		).toEqual([]);
	});

	test("deleting infractions deletes their files, after a webhook change too", async () => {
		const given = await infraction();
		await post(given, use(config()), "a.png");
		use(config({}, OTHER_WEBHOOK_ID));

		await InfractionManager.deleteGuildInfractions(GUILD_ID, [given.id]);

		await vi.waitFor(() => expect(shown()).toEqual([]));
	});

	test("deleting a message deletes its evidence only when the server wants that", async () => {
		const given = await infraction();
		const other = await infraction();
		await post(given, use(config()), "a.png");
		await post(given, use(config()), "b.png");
		await post(other, use(config()), "c.png");
		const [messageId] = [...channel.keys()];
		channel.delete(messageId!);

		await EvidenceManager.messagesDeleted(GUILD_ID, [messageId!]);
		expect(await evidence(given)).toHaveLength(2);

		use(config({ delete_with_message: true }));
		await EvidenceManager.messagesDeleted(GUILD_ID, [messageId!]);

		expect(await evidence(given)).toEqual([]);
		expect(await evidence(other)).toHaveLength(1);
		expect(shown()).toEqual([["SPOILER_c.png"]]);
		await vi.waitFor(async () =>
			expect(
				await database.database
					.selectFrom("EvidenceMessage")
					.select("infraction_id")
					.execute()
			).toEqual([{ infraction_id: other.id }])
		);
	});

	test("files stay when the server keeps them, unless they're erased for a person", async () => {
		const settings = use(config({ delete_stored_files: false }));
		const [kept, erased] = [await infraction(), await infraction()];
		await post(kept, settings, "kept.png");
		await post(erased, settings, "erased.png");
		await database.database
			.updateTable("EvidenceMessage")
			.set({ erase: true })
			.where("infraction_id", "=", erased.id)
			.execute();

		// The developer panel deletes rows itself, so only the sweep finds them.
		await database.database.deleteFrom("Infraction").execute();
		await MediaEvidence.sweep();

		expect(shown()).toEqual([["SPOILER_kept.png"]]);
	});

	test("a failed deletion is tried again later, not on every sweep", async () => {
		const given = await infraction();
		await post(given, use(config()), "a.png");
		const route = Routes.webhookMessage(WEBHOOK_ID, "token", [...channel.keys()][0]!);
		discord.answer(RequestMethod.Delete, route, request => {
			throw discordError(request, 403, 50_001, "Missing Access");
		});
		await database.database.deleteFrom("Infraction").execute();

		await MediaEvidence.sweep();
		await MediaEvidence.sweep();

		expect(discord.sent(RequestMethod.Delete, route)).toHaveLength(1);
		expect(
			await database.database
				.selectFrom("EvidenceMessage")
				.select("attempts")
				.executeTakeFirst()
		).toEqual({ attempts: 1 });
	});

	test("a punishment stands when files can't be saved, and names them", async () => {
		const settings = use(config());
		const result = await ModerationManager.warn({
			target,
			executor: moderator,
			reason: null,
			expiration: null,
			config: settings,
			media: new MediaUpload(
				[
					attachment("good.png"),
					attachment("gone.png"),
					attachment("big.png", 21 * MEGABYTE)
				],
				moderator,
				settings
			)
		});
		const followUp = await result.followUp;
		await InfractionActions.waitForBackground(GUILD_ID, target.id);

		expect(result.type).toBe("normal");
		expect(shown()).toEqual([["SPOILER_good.png"]]);

		const text = JSON.stringify(followUp);
		expect(text).toContain("gone.png: couldn't be downloaded");
		expect(text).toContain("big.png: bigger than 20 MB");
		expect(text).not.toContain("good.png");
	});

	test("a file is saved when Discord serves more bytes than it listed", async () => {
		const settings = use(config());
		const data = "longer than listed";
		vi.stubGlobal(
			"fetch",
			async () =>
				new Response(data, { headers: { "content-length": String(data.length) } })
		);

		const upload = new MediaUpload([attachment("a.png", 1)], moderator, settings);
		const result = await upload.finish(await infraction());

		expect(result.failed).toEqual([]);
		expect(shown()).toEqual([["SPOILER_a.png"]]);
	});

	test("a refused punishment saves nothing and frees its place", async () => {
		const settings = use(config());

		// More refusals than uploads run at once, so a kept place would block the last one.
		for (let attempt = 0; attempt < 5; attempt += 1)
			await ModerationManager.warn({
				target: moderator,
				executor: moderator,
				reason: null,
				expiration: null,
				config: settings,
				media: new MediaUpload([attachment("a.png")], moderator, settings)
			});

		expect(shown()).toEqual([]);

		const given = await infraction();
		const upload = new MediaUpload([attachment("b.png")], moderator, settings);
		await upload.finish(given);

		expect(shown()).toEqual([["SPOILER_b.png"]]);
	});
});
