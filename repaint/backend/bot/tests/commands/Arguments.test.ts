import { Routes } from "@discordjs/core";
import { RequestMethod } from "@discordjs/rest";
import { GuildMessage } from "@repaint/discord-core";
import { beforeEach, describe, expect, test } from "vitest";
import Ban from "@root/commands/Ban.js";
import Warn from "@root/commands/Warn.js";
import { EVIDENCE_FLAG } from "@lib/infractions/Evidence.js";
import { PURGE_FLAG, PunishmentPurge } from "@lib/infractions/PunishmentPurge.js";
import { GUILD_ID, TestDiscord, discordError } from "../support/Discord.js";
import { testRuntime } from "../support/Runtime.js";

let discord: TestDiscord;
let channelId: string;
let moderatorId: string;

beforeEach(() => {
	discord = new TestDiscord();
	testRuntime.client = discord.client;
	channelId = discord.channel().id;
	moderatorId = discord.member().id;
});

/**
 * A message from the moderator in the test channel.
 *
 * @param content What it says.
 * @param replyTo The message it replies to.
 * @returns The message.
 */
function sent(content: string, replyTo?: GuildMessage): GuildMessage {
	return discord.message({ authorId: moderatorId, channelId, content, replyTo });
}

/**
 * Reads `!warn`'s arguments the way the command does.
 *
 * @param parameters What follows `!warn`.
 * @param message The message they came in.
 * @returns What was read.
 */
async function readWarn(parameters: string, message = sent(`!warn ${parameters}`)) {
	const args = new Warn().constructArgumentParser(message, parameters);
	const replied = PunishmentPurge.replied(message);

	return {
		target: await args.getMember(replied?.author.id),
		expiration: args.getDuration(),
		reason: args.restString(),
		evidence: args.getOptions(...EVIDENCE_FLAG.keys),
		purge: args.getOption(...PURGE_FLAG.keys)
	};
}

describe("punishment arguments", () => {
	test("a mention, a length, a reason and a purge", async () => {
		const target = discord.member();

		expect(await readWarn(`<@${target.id}> 30d Being rude -m 5`)).toMatchObject({
			target: { id: target.id },
			expiration: "30d",
			reason: "Being rude",
			purge: "5"
		});
	});

	test("an ID works like a mention, and the length is optional", async () => {
		const target = discord.member();

		expect(await readWarn(`${target.id} Being rude`)).toMatchObject({
			target: { id: target.id },
			expiration: null,
			reason: "Being rude"
		});
	});

	test("flags may come anywhere, in long or short form", async () => {
		const target = discord.member();

		expect(
			await readWarn(`--messages=10 <@${target.id}> 1h Spam -e https://a.example/1`)
		).toMatchObject({
			target: { id: target.id },
			expiration: "1h",
			reason: "Spam",
			purge: "10",
			evidence: ["https://a.example/1"]
		});
	});

	test("evidence can be given more than once", async () => {
		const target = discord.member();
		const { evidence } = await readWarn(
			`<@${target.id}> Spam -e https://a.example/1 -e https://a.example/2`
		);

		expect(evidence).toEqual(["https://a.example/1", "https://a.example/2"]);
	});

	test("a word that isn't a length starts the reason", async () => {
		const target = discord.member();

		expect(await readWarn(`<@${target.id}> because I said so`)).toMatchObject({
			expiration: null,
			reason: "because I said so"
		});
	});

	test("replying to a message targets its author, and everything else still parses", async () => {
		const author = discord.member();
		const rude = discord.message({ authorId: author.id, channelId, content: "rude" });
		const reply = sent("!warn 30d Toxicity -m 5", rude);

		expect(await readWarn("30d Toxicity -m 5", reply)).toMatchObject({
			target: { id: author.id },
			expiration: "30d",
			reason: "Toxicity",
			purge: "5"
		});
	});

	test("a mention beats the replied author", async () => {
		const author = discord.member();
		const other = discord.member();
		const reply = sent(
			`!warn <@${other.id}> Spam`,
			discord.message({ authorId: author.id, channelId, content: "hi" })
		);

		expect((await readWarn(`<@${other.id}> Spam`, reply)).target?.id).toBe(other.id);
	});

	test("a reply in another channel isn't used", () => {
		const elsewhere = discord.message({
			authorId: discord.member().id,
			channelId: discord.channel().id,
			content: "hi"
		});

		expect(PunishmentPurge.replied(sent("!warn Spam", elsewhere))).toBeNull();
	});

	test("someone who isn't in the server is no member", async () => {
		expect((await readWarn("200000000000000099 Spam")).target).toBeNull();
	});

	test("ban falls back to the user when they aren't a member", async () => {
		const userId = "200000000000000099";
		discord.answer(RequestMethod.Get, Routes.user(userId), () => ({
			id: userId,
			username: "gone",
			global_name: null,
			discriminator: "0",
			avatar: null
		}));
		const parameters = `${userId} Raid`;
		const args = new Ban().constructArgumentParser(sent(`!ban ${parameters}`), parameters);

		expect((await args.getMemberOrUser())?.id).toBe(userId);
	});

	test("Discord failing for another reason isn't mistaken for a missing member", async () => {
		const target = "200000000000000098";
		discord.answer(RequestMethod.Get, Routes.guildMember(GUILD_ID, target), request => {
			throw discordError(request, 500, 0, "Internal Server Error");
		});

		await expect(readWarn(`${target} Spam`)).rejects.toThrow();
	});
});
