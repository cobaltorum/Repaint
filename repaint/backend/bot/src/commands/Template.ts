import {
	ButtonStyle,
	ChannelType,
	ComponentType,
	OverwriteType,
	PermissionFlagsBits,
	RESTAPIChannelPatchOverwrite,
	Snowflake
} from "@discordjs/core";
import {
	BuiltInCommandDefinitions,
	DefaultGuildConfig,
	RawGuildConfig,
	RiskCheck,
	setContentScanning,
	setRiskCheck,
	tierLimit
} from "@repaint/config";
import { ResponseRenderResult } from "@repaint/responses";
import { ButtonInteraction, GuildMessage } from "@repaint/discord-core";
import { client, log } from "@root/Runtime.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { fetchBotAvatar } from "@lib/Settings.js";
import { TierManager } from "@lib/Tiers.js";
import { Command, CommandResponse } from "@handlers/Commands.js";

/**
 * How long the confirmation can be answered, in milliseconds.
 */
const PROMPT_LIFETIME_MS = 60_000;

/**
 * Why the template refuses anyone but the server's owner.
 */
const OWNER_ONLY =
	"Only this server's owner can run the template, so it can never wipe a server by mistake.";

/**
 * The reason every change is recorded under in the audit log.
 */
const AUDIT = { reason: "Test server template applied by a Repaint developer." };

/**
 * The roles the template creates, highest first. Moderator sees every category; each Access role
 * opens one category; Immunity Role is immune wherever Repaint has immunity.
 */
const ROLES = [
	{
		key: "moderator",
		name: "Moderator",
		color: 0x5865f2,
		hoist: true,
		permissions:
			PermissionFlagsBits.KickMembers |
			PermissionFlagsBits.BanMembers |
			PermissionFlagsBits.ModerateMembers |
			PermissionFlagsBits.ManageMessages |
			PermissionFlagsBits.ManageNicknames |
			PermissionFlagsBits.ViewAuditLog
	},
	{ key: "immunity", name: "Immunity Role", color: 0xf1c40f, hoist: true, permissions: 0n },
	{
		key: "infractions",
		name: "Infractions Access",
		color: 0xe67e22,
		hoist: false,
		permissions: 0n
	},
	{ key: "reports", name: "Reports Access", color: 0x2ecc71, hoist: false, permissions: 0n },
	{ key: "lockdown", name: "Lockdown Access", color: 0xe74c3c, hoist: false, permissions: 0n },
	{ key: "automod", name: "AutoMod Access", color: 0x9b59b6, hoist: false, permissions: 0n }
] as const;

type RoleKey = (typeof ROLES)[number]["key"];

/**
 * A text channel the template creates.
 */
interface ChannelPlan {
	readonly key: ChannelKey;
	readonly name: string;
	readonly topic: string;
	/** Who sees it, when not its category's viewers. */
	readonly viewers?: readonly RoleKey[];
	/** Whether it's age-restricted, as AI Auto Moderation alerts require. */
	readonly nsfw?: boolean;
}

type ChannelKey =
	| "start"
	| "moderationLogs"
	| "messageLogs"
	| "serverLogs"
	| "automodLogs"
	| "infractions"
	| "quickActions"
	| "reportHere"
	| "reportReview"
	| "banRequestReview"
	| "lockdownOne"
	| "lockdownTwo"
	| "slowmode"
	| "automod"
	| "detectionAlerts";

/**
 * The categories and channels the template creates. Moderator sees every category, so it's left
 * out of the viewers; "everyone" leaves a category open.
 */
const LAYOUT: readonly {
	readonly name: string;
	readonly viewers: readonly RoleKey[] | "everyone";
	readonly channels: readonly ChannelPlan[];
}[] = [
	{
		name: "Start Here",
		viewers: "everyone",
		channels: [
			{ key: "start", name: "start-here", topic: "Which role opens which test category." }
		]
	},
	{
		name: "Logs",
		viewers: [],
		channels: [
			{
				key: "moderationLogs",
				name: "moderation-logs",
				topic: "Infractions, evidence and quick actions."
			},
			{
				key: "messageLogs",
				name: "message-logs",
				topic: "Deleted, edited and bulk-deleted messages."
			},
			{
				key: "serverLogs",
				name: "server-logs",
				topic: "Members, roles, channels, join protection and the name filter."
			},
			{
				key: "automodLogs",
				name: "automod-logs",
				topic: "AutoMod actions and AI Auto Moderation activity."
			}
		]
	},
	{
		name: "Infraction Testing",
		viewers: ["infractions"],
		channels: [
			{
				key: "infractions",
				name: "infractions",
				topic: "Warn, mute, kick and ban, and the infraction commands."
			},
			{
				key: "quickActions",
				name: "quick-actions",
				topic: "Reaction-triggered mutes and purges."
			}
		]
	},
	{
		name: "Report Testing",
		viewers: ["reports"],
		channels: [
			{
				key: "reportHere",
				name: "report-here",
				topic: "Post messages to report, and request bans from here."
			},
			{
				key: "reportReview",
				name: "report-review",
				topic: "Message reports waiting for review.",
				viewers: []
			},
			{
				key: "banRequestReview",
				name: "ban-request-review",
				topic: "Ban requests waiting for review.",
				viewers: []
			}
		]
	},
	{
		name: "Lockdown Testing",
		viewers: ["lockdown"],
		channels: [
			{ key: "lockdownOne", name: "lockdown-one", topic: "Locked by a server lockdown." },
			{ key: "lockdownTwo", name: "lockdown-two", topic: "Locked by a server lockdown." },
			{ key: "slowmode", name: "slowmode", topic: "Slowmode and Adaptive Slowmode." }
		]
	},
	{
		name: "AutoMod Testing",
		viewers: ["automod"],
		channels: [
			{
				key: "automod",
				name: "automod",
				topic: "Trigger AutoMod rules and AI Auto Moderation here."
			},
			{
				key: "detectionAlerts",
				name: "detection-alerts",
				topic: "AI Auto Moderation alerts. Age-restricted, as alerts require.",
				viewers: [],
				nsfw: true
			}
		]
	}
];

/**
 * Which log channel each logging category posts to. Typed by the settings, so a new category
 * won't compile until it's given a channel here.
 */
const LOG_CHANNELS: Record<keyof RawGuildConfig["logging"], ChannelKey> = {
	infractions: "moderationLogs",
	evidence: "moderationLogs",
	quick_mutes: "moderationLogs",
	quick_purges: "moderationLogs",
	quick_mute_results: "moderationLogs",
	quick_purge_results: "moderationLogs",
	reports: "moderationLogs",
	ban_requests: "moderationLogs",
	ban_request_results: "moderationLogs",
	messages: "messageLogs",
	members: "serverLogs",
	channels: "serverLogs",
	roles: "serverLogs",
	join_protection: "serverLogs",
	name_filter: "serverLogs",
	automod: "automodLogs",
	detection: "automodLogs"
};

/**
 * The swears AutoMod and AI Auto Moderation filter. Matched as whole words, so "class" or
 * "assess" don't trip it. shortcut: swears only, no slurs, add those in the dashboard's
 * dictionary if a test needs them.
 */
const SWEARS = [
	"fuck",
	"fucking",
	"fucker",
	"motherfucker",
	"shit",
	"bullshit",
	"bitch",
	"asshole",
	"bastard",
	"dick",
	"dickhead",
	"cunt",
	"cock",
	"pussy",
	"whore",
	"slut",
	"wanker",
	"twat",
	"prick",
	"douchebag"
];

/**
 * The Risk Analysis checks turned on. The rest need lists or rules of their own first.
 */
const RISK_CHECKS: readonly RiskCheck[] = [
	"young_account",
	"quick_return",
	"join_wave",
	"copy_paste",
	"mass_mention",
	"channel_spike",
	"flag_surge"
];

/**
 * A template waiting for confirmation.
 */
interface PendingTemplate {
	readonly developerId: Snowflake;
	readonly guildId: Snowflake;
	readonly channelId: Snowflake;
	readonly promptId: Snowflake;
}

export default class Template extends Command {
	/**
	 * Templates waiting for confirmation, by the ID of the command message that asked.
	 */
	private static readonly _pending = new Map<string, PendingTemplate>();

	public constructor() {
		super({
			name: "template",
			description:
				"Wipe a server you own and rebuild it as a test server, with Repaint's settings pointed at it.",
			isDeveloper: true
		});
	}

	public async executeMessage(message: GuildMessage): Promise<CommandResponse | null> {
		if (!(await isOwner(message.guildId, message.author.id))) return reply(OWNER_ONLY);

		const bot = await client.fetchGuildMember(message.guildId, client.user.id);

		// Administrator lets the bot delete everything and see every channel it creates.
		if (!bot.permissions.has(PermissionFlagsBits.Administrator))
			return reply("Give Repaint the Administrator permission in this server first.");

		const sent = await client.createChannelMessage(message.channelId, {
			content: "**This deletes every channel and every role Repaint can delete in this server, and resets its Repaint settings.** It then rebuilds the server as a test server. Only use it in a throwaway server.",
			allowed_mentions: { parse: [] },
			message_reference: { message_id: message.id, fail_if_not_exists: false },
			components: [
				{
					type: ComponentType.ActionRow,
					components: [
						{
							type: ComponentType.Button,
							style: ButtonStyle.Danger,
							label: "Wipe and rebuild",
							custom_id: `template:confirm:${message.id}`
						},
						{
							type: ComponentType.Button,
							style: ButtonStyle.Secondary,
							label: "Cancel",
							custom_id: `template:cancel:${message.id}`
						}
					]
				}
			]
		});

		Template._pending.set(message.id, {
			developerId: message.author.id,
			guildId: message.guildId,
			channelId: sent.channelId,
			promptId: sent.id
		});

		setTimeout(() => {
			if (!Template._pending.delete(message.id)) return;

			void client
				.editChannelMessage(sent.channelId, sent.id, {
					content: "This template confirmation expired. Run the command again.",
					components: []
				})
				.catch(() => null);
		}, PROMPT_LIFETIME_MS).unref();

		return null;
	}

	/**
	 * Answers a press of the confirmation's buttons.
	 *
	 * @param interaction The press.
	 * @param action Which button.
	 * @param commandId The ID of the command message that asked.
	 * @returns A refusal shown only to whoever pressed, or null once the press is handled.
	 */
	public static async answer(
		interaction: ButtonInteraction<"guild">,
		action: "confirm" | "cancel",
		commandId: string
	): Promise<ResponseRenderResult | null> {
		const pending = Template._pending.get(commandId);

		if (pending && interaction.user.id !== pending.developerId)
			return reply("Only the developer who ran the command can answer it.");

		// Claimed before anything else, so two presses can't both wipe the server.
		Template._pending.delete(commandId);
		await client.deferInteractionUpdate(interaction);

		if (!pending || action === "cancel") {
			await client.editChannelMessage(
				interaction.message.channelId,
				interaction.message.id,
				{
					content: pending
						? "Cancelled. Nothing changed."
						: "This confirmation expired.",
					components: []
				}
			);
			return null;
		}

		// Asked again, since ownership can change while the confirmation waits.
		if (!(await isOwner(pending.guildId, interaction.user.id))) {
			await client.editChannelMessage(pending.channelId, pending.promptId, {
				content: OWNER_ONLY,
				components: []
			});
			return null;
		}

		await client
			.editChannelMessage(pending.channelId, pending.promptId, {
				content: "Wiping and rebuilding the server…",
				components: []
			})
			.catch(() => null);

		try {
			const { startChannelId, problems } = await Template._apply(pending.guildId);

			await client.createChannelMessage(startChannelId, {
				content: describeTemplate(pending.developerId, problems),
				allowed_mentions: { users: [pending.developerId] }
			});
		} catch (error) {
			log.error(
				{ err: error, guildId: pending.guildId, component: "template" },
				"The test server template failed."
			);

			// The channel it was run from is likely gone, so the developer hears about it directly.
			await client
				.createDMMessage(pending.developerId, {
					content: `The test server template failed partway in \`${pending.guildId}\`: ${errorMessage(error)}. Run it again to start over.`
				})
				.catch(() => null);
		}

		return null;
	}

	/**
	 * Wipes the server, builds the layout, and points Repaint's settings at it.
	 *
	 * @param guildId The server.
	 * @returns The start-here channel, and anything that couldn't be deleted.
	 */
	private static async _apply(
		guildId: Snowflake
	): Promise<{ startChannelId: Snowflake; problems: string[] }> {
		const problems: string[] = [];

		for (const channel of (await client.fetchGuildChannels(guildId)).values()) {
			await client
				.deleteChannel(channel.id, AUDIT)
				.catch(error =>
					problems.push(`Couldn't delete #${channel.name}: ${errorMessage(error)}`)
				);
		}

		const bot = await client.fetchGuildMember(guildId, client.user.id, { force: true });

		for (const role of (await client.fetchGuildRoles(guildId)).values()) {
			// @everyone and roles owned by bots or integrations can't be deleted.
			if (role.id === guildId || role.managed) continue;

			if (!bot.highestRole || bot.highestRole.comparePositionTo(role) <= 0) {
				problems.push(`Kept @${role.name}: it's above or at Repaint's highest role.`);
				continue;
			}

			await client
				.deleteGuildRole(guildId, role.id, AUDIT)
				.catch(error =>
					problems.push(`Couldn't delete @${role.name}: ${errorMessage(error)}`)
				);
		}

		const roles = new Map<RoleKey, Snowflake>();

		// A new role goes just above @everyone, so creating them lowest first leaves them in order.
		for (const plan of [...ROLES].reverse()) {
			const role = await client.createGuildRole(
				guildId,
				{
					name: plan.name,
					color: plan.color,
					hoist: plan.hoist,
					mentionable: true,
					permissions: String(plan.permissions)
				},
				AUDIT
			);

			roles.set(plan.key, role.id);
		}

		const channels = new Map<ChannelKey, Snowflake>();

		for (const category of LAYOUT) {
			const parent = await client.createGuildChannel(
				guildId,
				{
					name: category.name,
					type: ChannelType.GuildCategory,
					permission_overwrites: overwrites(guildId, category.viewers, roles)
				},
				AUDIT
			);

			for (const plan of category.channels) {
				const channel = await client.createGuildChannel(
					guildId,
					{
						name: plan.name,
						type: ChannelType.GuildText,
						topic: plan.topic,
						nsfw: plan.nsfw ?? false,
						parent_id: parent.id,
						permission_overwrites: overwrites(
							guildId,
							plan.viewers ?? category.viewers,
							roles
						)
					},
					AUDIT
				);

				channels.set(plan.key, channel.id);
			}
		}

		await ConfigManager.setGuildConfig(
			guildId,
			await buildSettings(guildId, roles, key => channels.get(key)!)
		);

		return { startChannelId: channels.get("start")!, problems };
	}
}

/**
 * Builds settings with every feature on, pointed at the template's channels and roles.
 *
 * @param guildId The server, whose tier caps the AI Auto Moderation flows.
 * @param roles The created roles.
 * @param channel Gets a created channel's ID.
 * @returns The settings to save.
 */
async function buildSettings(
	guildId: Snowflake,
	roles: Map<RoleKey, Snowflake>,
	channel: (key: ChannelKey) => Snowflake
): Promise<RawGuildConfig> {
	const config = structuredClone(DefaultGuildConfig);
	const avatar = await fetchBotAvatar().catch(() => null);
	const created = new Map<ChannelKey, { url: string; channel_id: Snowflake }>();

	// One webhook per channel, shared by every setting that posts there.
	const webhook = async (key: ChannelKey) => {
		const existing = created.get(key);
		if (existing) return existing;

		const made = await client.createChannelWebhook(
			channel(key),
			avatar ? { name: "Repaint", avatar } : { name: "Repaint" },
			AUDIT
		);

		if (!made.token) throw new Error("Discord did not provide a webhook token.");

		const value = {
			url: `https://discord.com/api/webhooks/${made.id}/${made.token}`,
			channel_id: channel(key)
		};

		created.set(key, value);
		return value;
	};

	const moderator = [roles.get("moderator")!];
	const immunity = [roles.get("immunity")!];

	for (const category of Object.keys(LOG_CHANNELS) as (keyof typeof LOG_CHANNELS)[])
		config.logging[category].webhooks = [await webhook(LOG_CHANNELS[category])];

	config.dashboard.moderation_roles = moderator;
	config.infractions.immune_roles.global = immunity;
	config.automod.dehoist_exempt_roles = immunity;

	config.message_reports.webhook = await webhook("reportReview");
	config.message_reports.reviewer_roles = moderator;
	config.message_reports.immune_roles = immunity;

	config.ban_requests.webhook = await webhook("banRequestReview");
	config.ban_requests.reviewer_roles = moderator;
	config.ban_requests.immune_roles = immunity;

	config.quick_actions.mutes.allowed_roles = moderator;
	config.quick_actions.purges.allowed_roles = moderator;

	config.lockdown.lockdown_channels = [channel("lockdownOne"), channel("lockdownTwo")];
	config.lockdown.locked_roles = [roles.get("lockdown")!];

	for (const command of BuiltInCommandDefinitions)
		if (command.isOffByDefault) config.commands.overrides[command.name] = { enabled: true };

	config.message_reports.enabled = true;
	config.ban_requests.enabled = true;
	config.quick_actions.mutes.enabled = true;
	config.quick_actions.purges.enabled = true;
	config.highlights.enabled = true;
	config.automod.dehoist_names = true;

	// Logs who fails instead of kicking, so test accounts can still join.
	Object.assign(config.join_protection, {
		screen_joins: true,
		blocked_username_pattern_dictionaries: ["blocked-names"],
		confusables: true,
		hidden_characters: true,
		leetspeak: true,
		spaced_letters: true,
		screening_action: "None",
		detect_raids: true,
		raid_action: "None"
	});

	config.adaptive_slowmode.groups = [
		{
			type: "Automatic",
			name: "Slowmode Testing",
			channels: [channel("slowmode")],
			maximum_slowmode_ms: 30_000,
			sensitivity: "Normal",
			minimum_messages: 15
		}
	];

	config.dictionaries = [
		{ type: "Words", id: "swears", name: "Swears", entries: SWEARS },
		{ type: "Patterns", id: "blocked-names", name: "Blocked Names", entries: ["^blockme"] }
	];

	// Scoped to #automod, so filters don't get in the way of testing other features.
	const scope = {
		include_channels: [channel("automod")],
		exclude_channels: [],
		include_roles: [],
		exclude_roles: immunity,
		include_users: [],
		exclude_users: []
	};

	config.automod.rules = [
		{
			id: "swears",
			name: "Swears",
			enabled: true,
			priority: 0,
			match: "Any",
			stop_processing: true,
			affects_webhooks: false,
			affects_administrators: false,
			cooldown_ms: 0,
			scope,
			triggers: [
				{
					type: "Words",
					word_dictionaries: ["swears"],
					match: "WholeWord",
					case_sensitive: false,
					normalize: true,
					// Catches "fμck", "f.u.c.k", "fvck" and the like, to test filter bypasses.
					confusables: true,
					hidden_characters: true,
					leetspeak: true,
					spaced_letters: true
				}
			],
			actions: [
				{ type: "Delete" },
				{
					type: "CreateInfractions",
					warn: { reason: "Swearing.", duration: null, notify_target: null },
					mute: null,
					kick: null,
					ban: null
				}
			]
		},
		{
			id: "spam",
			name: "Spam",
			enabled: true,
			priority: 1,
			match: "Any",
			stop_processing: true,
			affects_webhooks: false,
			affects_administrators: false,
			cooldown_ms: 10_000,
			scope,
			triggers: [
				{ type: "MessageSpam", amount: 5, within_ms: 5_000 },
				{ type: "DuplicateSpam", amount: 3, within_ms: 10_000, case_sensitive: false },
				{
					type: "Mentions",
					maximum: 5,
					count_roles: true,
					count_everyone: true,
					count_duplicates: false
				}
			],
			actions: [
				{ type: "Delete" },
				{
					type: "CreateInfractions",
					warn: null,
					mute: { reason: "Spamming.", duration: "5m", notify_target: null },
					kick: null,
					ban: null
				}
			]
		},
		{
			id: "caps",
			name: "Caps",
			enabled: true,
			priority: 2,
			match: "Any",
			stop_processing: true,
			affects_webhooks: false,
			affects_administrators: false,
			cooldown_ms: 0,
			scope,
			triggers: [{ type: "Caps", percentage: 80, minimum_characters: 10 }],
			actions: [{ type: "Delete" }]
		}
	];

	config.automod.name_rules = [
		{
			id: "name-swears",
			name: "Swears in names",
			enabled: true,
			priority: 0,
			match: "Any",
			stop_processing: true,
			affects_administrators: false,
			scope: {
				include_roles: [],
				exclude_roles: immunity,
				include_users: [],
				exclude_users: []
			},
			triggers: [
				{
					type: "Words",
					word_dictionaries: ["swears"],
					match: "WholeWord",
					case_sensitive: false,
					normalize: true,
					// Catches "fμck", "f.u.c.k", "fvck" and the like, to test filter bypasses.
					confusables: true,
					hidden_characters: true,
					leetspeak: true,
					spaced_letters: true
				}
			],
			actions: [{ type: "Rename" }]
		}
	];

	config.detection.enabled = true;
	config.detection.reviewer_roles = moderator;
	config.detection.alerts.webhook = await webhook("detectionAlerts");
	config.detection.alerts.mention_roles = moderator;
	config.detection.risk_analysis.peaks.webhook = await webhook("automodLogs");

	const analysis = config.detection.content_analysis;

	analysis.include_channels = [channel("automod")];
	analysis.immune_roles = immunity;
	analysis.filter_bypass.enabled = true;
	analysis.filter_bypass.word_dictionaries = ["swears"];
	// A rule only a test would have, so a hit is plainly the system working.
	analysis.custom_signals = [
		{
			id: "dolphin_shaming",
			name: "Dolphin Shaming",
			instructions:
				"Flag messages that insult, mock or shame dolphins, such as calling them stupid, ugly or overrated. Praise or neutral facts about dolphins don't count.",
			enabled: true,
			cutoff: 2,
			weight: 100,
			min_confidence: 0,
			expires_after: "24h",
			ask_when: "",
			only_when_asked: false,
			reads: "messages"
		}
	];

	// The same helpers as the dashboard's switches, which add the flows the signals need.
	const flowLimit = tierLimit("detection_flows", (await TierManager.getState(guildId)).tier);
	let detection = setContentScanning(config.detection, true, flowLimit) ?? config.detection;

	for (const check of RISK_CHECKS)
		detection = setRiskCheck(detection, check, true, flowLimit) ?? detection;

	return { ...config, detection };
}

/**
 * Hides a channel from everyone but its viewers and Moderator, or leaves it open.
 *
 * @param guildId The server, whose ID is @everyone's.
 * @param viewers The Access roles that see it, or "everyone".
 * @param roles The created roles.
 * @returns The permission overwrites.
 */
function overwrites(
	guildId: Snowflake,
	viewers: readonly RoleKey[] | "everyone",
	roles: Map<RoleKey, Snowflake>
): RESTAPIChannelPatchOverwrite[] {
	if (viewers === "everyone") return [];

	const view = String(PermissionFlagsBits.ViewChannel);

	return [
		{ id: guildId, type: OverwriteType.Role, deny: view },
		...[...new Set<RoleKey>(["moderator", ...viewers])].map(key => ({
			id: roles.get(key)!,
			type: OverwriteType.Role,
			allow: view
		}))
	];
}

/**
 * Explains the rebuilt server in its start-here channel.
 *
 * @param developerId Who ran the template, to mention.
 * @param problems Anything that couldn't be deleted.
 * @returns The message.
 */
function describeTemplate(developerId: Snowflake, problems: readonly string[]): string {
	const lines = [
		`<@${developerId}> The test server is ready. Give yourself or a test account these roles:`,
		"- **Moderator**: sees every category, reviews reports, ban requests and AI Auto Moderation cases, and opens the moderation dashboard.",
		"- **Immunity Role**: immune to infractions, reports, ban requests, dehoisting and content analysis.",
		"- **Infractions Access**, **Reports Access**, **Lockdown Access**, **AutoMod Access**: each opens its test category. Lockdown locks Lockdown Access in #lockdown-one and #lockdown-two.",
		"",
		"",
		"Every feature is on and points here:",
		'- **#automod**: swears are deleted with a warning, spam and mass mentions get a 5 minute mute, and all-caps messages are deleted. AI Auto Moderation scans it for swears spelled to dodge the filter, and for **Dolphin Shaming**, a test-only rule (try "dolphins are stupid").',
		"- **#slowmode**: Adaptive Slowmode turns on when it gets busy. **#quick-actions**: Moderator can mute and purge with reactions.",
		'- Names with swears are renamed, and joins whose name starts with "blockme" fail screening. Screening and raids only log, so test accounts can still join.',
		"- AutoMod and AI Auto Moderation skip Administrators and Immunity Role, so test them from an account without either."
	];

	if (problems.length) {
		lines.push(
			"",
			"**Left as it was:**",
			...problems.slice(0, 10).map(problem => `- ${problem}`)
		);
		if (problems.length > 10) lines.push(`- …and ${problems.length - 10} more.`);
	}

	return lines.join("\n").slice(0, 2_000);
}

/**
 * Whether a user owns a server, asked of Discord rather than the cache, since it guards a wipe.
 *
 * @param guildId The server.
 * @param userId The user.
 * @returns Whether they own it.
 */
async function isOwner(guildId: Snowflake, userId: Snowflake): Promise<boolean> {
	const guild = await client.fetchGuild(guildId, undefined, { force: true });
	return guild.ownerId === userId;
}

/**
 * A plain reply.
 *
 * @param content The text.
 * @returns The response.
 */
function reply(content: string): CommandResponse {
	return {
		status: "ready",
		type: "normal",
		body: { content, allowed_mentions: { parse: [] } }
	};
}

/**
 * An error's message, for a developer.
 *
 * @param error What was thrown.
 * @returns Its message.
 */
function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
