/**
 * Records what the TypeScript version's commands say about themselves and how they read messages,
 * for the Rust version's tests. It connects to nothing: every setting is replaced first.
 *
 *   bun backend/core/tests/record.ts <folder with the TypeScript version, installed>
 */
import { join, resolve } from "node:path";
import { readdirSync } from "node:fs";

const reference = resolve(process.argv[2] ?? "../Repaint");
const bot = join(reference, "repaint/backend/bot/src");

// The bot reads its own .env, which doesn't replace what's set already.
Object.assign(process.env, {
	BOT_TOKEN: "OTk5OTk5OTk5OTk5OTk5OTk5.x.x",
	DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none",
	GATEWAY_REDIS_URL: "redis://127.0.0.1:1",
	DASHBOARD_REDIS_URL: "redis://127.0.0.1:1",
	PLUGIN_REDIS_URL: "redis://127.0.0.1:1",
	DEVELOPER_IDS: "1",
	SENTRY_DSN: "",
	AXIOM_API_KEY: "",
	JEV_API_KEY: "",
	OPENAI_API_KEY: "",
	R2_BUCKET: ""
});

const { Args } = await import(join(bot, "lib/handlers/Arguments.ts"));
const { formatUsage, guildRegistration } = await import(join(bot, "lib/handlers/Usage.ts"));
const { GuildConfigSchema } = await import(join(reference, "packages/config/src/index.ts"));

const defaults = { data: GuildConfigSchema.parse({}) };
/** Asks for reasons everywhere, and leaves mutes without a default length. */
const strict = structuredClone(defaults);
strict.data.infractions.enforce_reason_on = ["Warn", "Mute", "Kick", "Ban", "Unmute", "Unban"];
strict.data.infractions.defaults.mute_expiration = null;
strict.data.lockdown.enforce_reason = true;
strict.data.ban_requests.enforce_submission_reason = true;

const commands = [];

for (const file of readdirSync(join(bot, "commands")).sort()) {
	const command = new (await import(join(bot, "commands", file))).default();
	const usage = (config: unknown, message: boolean) =>
		formatUsage({ command, config, prefix: "!", message });

	commands.push({
		name: command.name,
		aliases: command.defaultAliases,
		description: command.description,
		category: command.category,
		examples: command.examples,
		flags: command.flags.map((flag: { keys: string[]; parseValue: boolean }) => ({
			keys: flag.keys,
			takesValue: flag.parseValue
		})),
		messageUsage: command.messageUsage,
		acknowledgement: command.acknowledgement,
		isDeveloper: command.isDeveloper,
		runsFromMessages: Boolean(command.executeMessage),
		registration: guildRegistration(command, defaults),
		strictRegistration: guildRegistration(command, strict),
		usage: { interaction: usage(defaults, false), message: usage(defaults, true) },
		strictUsage: { interaction: usage(strict, false), message: usage(strict, true) }
	});
}

const { Command } = await import(join(bot, "lib/handlers/Commands.ts"));
const isUser = (value: string) => Args.parseUserId(value) !== null;

class Reader extends Command {
	public constructor() {
		super({
			name: "reader",
			description: "Reads.",
			flags: [
				{ keys: ["silent", "s"], parseValue: false },
				{ keys: ["reason", "r"], parseValue: true },
				{ keys: ["from"], parseValue: true, acceptsValue: isUser }
			]
		});
	}
}

const texts = [
	"",
	"one two  three",
	"--silent rest of   it",
	"-s —reason spam 123456789012345678",
	"--reason=a:b --reason second",
	"--reason: x --reason= y -r",
	"--unknown value --silent=yes",
	"--from <@123456789012345678> 123456789012345679 no",
	"--from no 1",
	"--from --silent",
	"-- - — --=x",
	"a\nb  c --silent\nd",
	"--reason --silent tail",
	"--silent --silent \"quoted words\" 'x'",
	"—s --s=1 -reason:hello",
	"5 5.5 1e3 0x10 NaN abc 1h30m +10m -5m permanent",
	"yes NO Enabled off maybe",
	"<#123456789012345678> <@!123456789012345678> <@&123456789012345678> 1234567890123456"
];
const reader = new Reader();
const steps = [
	["string", (args: any) => args.getString()],
	["number", (args: any) => args.getNumber()],
	["id", (args: any) => args.getId()],
	["boolean", (args: any) => args.getBoolean()],
	["duration", (args: any) => args.getDuration()],
	["relativeDuration", (args: any) => args.getDuration(true)],
	["user", (args: any) => args.getParsed(Args.parseUserId)],
	["channel", (args: any) => args.getParsed(Args.parseChannelId)]
] as const;

const messages = texts.map(text => {
	const read = () => (reader as any).constructArgumentParser(null, text);
	const whole = read();
	const words = read();
	const all: string[] = [];

	while (!words.finished) all.push(words.getString());

	return {
		text,
		words: all,
		silent: whole.hasFlag("silent", "s"),
		reason: whole.getOption("reason", "r"),
		reasons: whole.getOptions("reason", "r"),
		from: whole.getOptions("from"),
		rest: whole.restString(),
		/** What each kind of value reads from every word on its own. */
		values: all.map(word =>
			Object.fromEntries(
				steps.map(([name, step]) => {
					const args = (reader as any).constructArgumentParser(null, word);
					return [name, step(args)];
				})
			)
		)
	};
});

const structures = join(reference, "packages/discord-core/src/structures");
const { transformChannel } = await import(join(structures, "channels/Transformers.ts"));
const { transformRole } = await import(join(structures, "guilds/Transformers.ts"));
const { client } = await import(join(bot, "Runtime.ts"));
const { Logging } = (await import(join(bot, "lib/Logging.ts"))) as any;

const guild_id = "100000000000000001";
const channel = { id: "300000000000000001", guild_id, name: "general", flags: 0, position: 1 };
const permission_overwrites = [
	{ id: guild_id, type: 0, allow: "1024", deny: "2048" },
	{ id: "400000000000000004", type: 1, allow: "0", deny: "18446744073709551615" }
];
const thread = {
	...channel,
	parent_id: "300000000000000002",
	owner_id: "400000000000000004",
	message_count: 1,
	member_count: 1,
	rate_limit_per_user: 0,
	thread_metadata: {
		archived: false,
		archive_timestamp: "2026-01-02T03:04:05.678000+00:00",
		auto_archive_duration: 1440,
		locked: false
	}
};
const channels = [
	{ ...channel, type: 0 },
	{
		...channel,
		type: 0,
		parent_id: "300000000000000002",
		topic: "Paint \"only\"",
		nsfw: true,
		rate_limit_per_user: 5,
		permission_overwrites
	},
	{ ...channel, type: 0, parent_id: null, topic: null, nsfw: false, permission_overwrites: [] },
	{ ...channel, type: 2, bitrate: 64000, user_limit: 0, parent_id: null, nsfw: false },
	{ ...channel, type: 4, permission_overwrites: [] },
	{ ...channel, type: 5, topic: "" },
	{ ...channel, type: 13, bitrate: 40000, user_limit: 50, topic: "Talks" },
	{
		...channel,
		type: 15,
		topic: "Guides",
		available_tags: [
			{ id: "5", name: "a", moderated: true, emoji_id: null, emoji_name: "🎨" },
			{ id: "6", name: "b", moderated: false, emoji_id: "7", emoji_name: null }
		],
		default_reaction_emoji: { emoji_id: null, emoji_name: "🎨" }
	},
	{ ...channel, type: 15, available_tags: [], default_reaction_emoji: null },
	{ ...channel, type: 16, available_tags: [] },
	{ ...thread, type: 10 },
	{ ...thread, type: 11 },
	{
		...thread,
		type: 12,
		thread_metadata: {
			...thread.thread_metadata,
			archived: true,
			locked: true,
			invitable: false,
			create_timestamp: "2026-01-01T00:00:00+00:00"
		}
	}
];
const role = { id: "2", name: "Painters", position: 1, color: 0, managed: false, flags: 0 };
const roles = [
	{
		...role,
		permissions: "0",
		colors: { primary_color: 0, secondary_color: null, tertiary_color: null },
		hoist: false,
		mentionable: false
	},
	{
		...role,
		permissions: "18446744073709551615",
		colors: { primary_color: 255, secondary_color: 11259375, tertiary_color: 1 },
		hoist: true,
		mentionable: true,
		icon: null,
		unicode_emoji: "🎨"
	}
];
const logs = {
	channels: channels.map(raw => {
		const read = transformChannel(client, structuredClone(raw) as any);
		return { raw, text: Logging._describe(Logging._channelValues(read)) };
	}),
	roles: roles.map(raw => {
		const read = transformRole(client, { ...structuredClone(raw), guild_id } as any);
		return { raw, text: Logging._describe(Logging._roleValues(read)) };
	}),
	changes: Logging._changes({ Name: "a", Topic: "b", Old: "c" }, { Name: "b", Topic: "b", New: "d" })
};

await Bun.write(
	join(import.meta.dir, "recorded.json"),
	`${JSON.stringify({ commands, messages, logs }, null, "\t")}\n`
);
console.log(`Recorded ${commands.length} commands and ${messages.length} messages.`);
process.exit(0);
