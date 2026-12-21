import { randomUUID } from "node:crypto";
import { PermissionFlagsBits, Snowflake } from "@discordjs/core";
import {
	RawGuildConfig,
	SettingNeed,
	SettingPermission,
	SettingRequirement,
	findNewSettingRequirements,
	getWebhookDestinations,
	webhooksOf,
	TIER_LIMITS,
	TierId,
	TierLimitKey,
	ServerLimits,
	tierAbove,
	tierLimit,
	tierName,
	GuildConfigSchema,
	assertDashboardGrants,
	checkTierLimits,
	findAltPatternProblem,
	findDictionaryIssues,
	createConfigHash
} from "@repaint/config";
import { Guild, Member } from "@repaint/discord-core";
import {
	DashboardLimit,
	DashboardPlan,
	MEDIA_EVIDENCE_WARNING,
	rpcRequestKeyPreview,
	rpcRequestRedeemKey,
	rpcRequestConfig,
	rpcRequestSaveConfig,
	rpcRequestCreateWebhook
} from "@repaint/dashboard-contracts";
import { BanRequestStatus, MessageReportStatus, UsageKind } from "@repaint/database";
import { RequestOutput, ResponseInput } from "@repaint/rpc";
import { DashboardError, DashboardContext } from "@lib/Dashboard.js";
import { isDiscordNotFoundError, parseDiscordWebhookURL, captureError } from "@lib/Utils.js";
import { client, dashboardRedis, database, log } from "@root/Runtime.js";
import { DeepReadonly, ConfigManager } from "@config/ConfigManager.js";
import { MessageManager } from "@lib/Messages.js";
import { AltLinkManager } from "@lib/detection/managers/AltLinkManager.js";
import { TierManager } from "@lib/Tiers.js";
import { StorageUsage } from "@lib/Storage.js";
import { byModerator, AuditLog } from "@lib/AuditLog.js";
import { disconnectedApps, pluginChanges, pluginSaveProblem } from "@lib/plugins/Store.js";
import { env } from "@root/Env.js";
import { checkDashboardAccess } from "@root/Rpc.js";
import { StatusManager } from "@lib/detection/managers/StatusManager.js";
import { PluginManager } from "@lib/plugins/Plugins.js";
import { AlertChannelManager } from "@lib/detection/managers/Discord.js";

/**
 * The permission bits behind each permission settings can make Repaint use.
 */
const PERMISSION_BITS: Readonly<Record<SettingPermission, bigint>> = {
	"Ban Members": PermissionFlagsBits.BanMembers,
	"Kick Members": PermissionFlagsBits.KickMembers,
	"Timeout Members": PermissionFlagsBits.ModerateMembers,
	"Manage Messages": PermissionFlagsBits.ManageMessages,
	"Manage Nicknames": PermissionFlagsBits.ManageNicknames,
	"Manage Roles": PermissionFlagsBits.ManageRoles,
	"View Audit Log": PermissionFlagsBits.ViewAuditLog
};

/**
 * Options for {@link assertEditorMaySave}.
 */
export interface EditorSaveCheck {
	/**
	 * The server being saved.
	 */
	readonly guild: Guild;

	/**
	 * The dashboard user saving it.
	 */
	readonly actorId: string;

	/**
	 * The saved settings.
	 */
	readonly current: DeepReadonly<RawGuildConfig>;

	/**
	 * The settings being saved.
	 */
	readonly next: RawGuildConfig;
}

/**
 * Checks that a dashboard user could do in Discord whatever a save newly has Repaint do, where the
 * server requires that. Repaint acts on settings with its own permissions, so without this anyone
 * given dashboard access could have it ban, kick, or give roles they couldn't themselves. The
 * owner can do all of it.
 *
 * @param check The server, the user, and the settings before and after.
 * @throws DashboardError naming the first setting they may not save, and why.
 */
export async function assertEditorMaySave(check: EditorSaveCheck): Promise<void> {
	const { guild, actorId, next } = check;

	// The switch is read from what is being saved, since only the owner and administrators may
	// change it, which the access check before this enforces.
	if (!next.dashboard.require_editor_permissions || guild.ownerId === actorId) return;

	const requirements = findNewSettingRequirements(check.current as RawGuildConfig, next);
	if (!requirements.length) return;

	const member = await fetchEditor(guild.id, actorId);

	for (const requirement of requirements) {
		const reason = await findMissingAbility(member, requirement.need);
		if (reason) throw createRefusal(requirement, reason, requirements.length);
	}
}

/**
 * Checks that a dashboard user could make a webhook in a channel themselves, where the server
 * requires that.
 *
 * @param data The server, its settings, the user, and the channel.
 * @throws DashboardError saying what they lack.
 */
export async function assertEditorMayCreateWebhook(data: {
	guild: Guild;
	config: DeepReadonly<RawGuildConfig>;
	actorId: string;
	channelId: string;
}): Promise<void> {
	const { guild, config, actorId, channelId } = data;
	if (!config.dashboard.require_editor_permissions || guild.ownerId === actorId) return;

	const member = await fetchEditor(guild.id, actorId);
	const channel = client.state.channels.peek(channelId);
	const permissions = channel?.isGuildBased() ? channel.permissionsFor(member) : null;

	if (!permissions?.has(PermissionFlagsBits.ManageWebhooks))
		throw new DashboardError(
			"You can't set up a webhook there, because you need the Manage Webhooks permission in that channel."
		);
}

/**
 * Fetches the dashboard user as Discord has them now.
 *
 * @param guildId The server.
 * @param userId The user.
 * @returns Their member.
 * @throws DashboardError when they aren't in the server.
 */
function fetchEditor(guildId: string, userId: string): Promise<Member> {
	return client.fetchGuildMember(guildId, userId, { force: true }).catch((error: unknown) => {
		if (isDiscordNotFoundError(error))
			throw new DashboardError("You need to be in this server to change that.");

		throw error;
	});
}

/**
 * Builds the error refusing a save.
 *
 * @param requirement The first setting they may not save.
 * @param reason Why, worded to follow "because".
 * @param total How many settings the save newly asks about.
 * @returns The error.
 */
function createRefusal(
	requirement: SettingRequirement,
	reason: string,
	total: number
): DashboardError {
	const note = total > 1 ? " Settings you haven't changed aren't checked again." : "";
	return new DashboardError(`You can't save ${requirement.setting}, because ${reason}.${note}`);
}

/**
 * Finds why a member couldn't do what a setting has Repaint do.
 *
 * @param member The dashboard user.
 * @param need What the setting needs.
 * @returns Why not, worded to follow "because", or null when they could.
 */
async function findMissingAbility(member: Member, need: SettingNeed): Promise<string | null> {
	if (need.type === "permission") {
		const bit = PERMISSION_BITS[need.permission];
		return member.permissions.has(bit) ? null : `you need the ${need.permission} permission`;
	}

	if (!member.permissions.has(PermissionFlagsBits.ManageRoles))
		return "you need the Manage Roles permission";

	if (need.type === "any_role") {
		// Replacing roles takes whatever roles Repaint can, so they need to be above Repaint.
		const repaint = await client.fetchGuildMember(member.guildId, client.user.id);
		const isAboveRepaint =
			!!member.highestRole &&
			!!repaint.highestRole &&
			member.highestRole.comparePositionTo(repaint.highestRole) > 0;

		return isAboveRepaint
			? null
			: "it replaces roles, so your highest role has to be above Repaint's";
	}

	// Nobody can be given @everyone, and a role that's gone can't be given at all.
	if (need.roleId === member.guildId) return null;

	const role = await client.fetchGuildRole(member.guildId, need.roleId).catch(() => null);
	if (!role) return null;

	if (role.managed) return `an integration manages the ${role.name} role`;

	const isBelowEditor = (member.highestRole?.comparePositionTo(role) ?? -1) > 0;
	return isBelowEditor ? null : `the ${role.name} role isn't below your highest role`;
}

/**
 * What an admin is told when the AI Auto Moderation alert channel isn't age-restricted.
 */
export const ALERT_CHANNEL_NOT_RESTRICTED =
	"AI Auto Moderation alerts need an age-restricted channel. Turn on Age-Restricted Channel in " +
	"the channel's settings, then save again.";

/**
 * The key caching the bot's webhook for a channel.
 *
 * @param guildId The channel's guild.
 * @param channelId The channel.
 */
export function webhookCacheKey(guildId: string, channelId: string): string {
	return `repaint:dashboard:webhook:${client.applicationId}:${guildId}:${channelId}`;
}

/**
 * Forgets a channel's cached webhook after Discord reports that its webhooks changed.
 *
 * @param guildId The channel's guild.
 * @param channelId The channel.
 */
export async function invalidateWebhook(guildId: string, channelId: string): Promise<void> {
	await dashboardRedis?.del(webhookCacheKey(guildId, channelId));
}

/**
 * Removes bot-owned webhooks that no saved destination uses anymore.
 * Call after persistence while holding the guild's configuration save lock.
 *
 * @param data The guild and its settings before and after the save.
 */
export async function deleteUnusedWebhooks(data: {
	/**
	 * The guild owning both configuration documents and any eligible webhooks.
	 */
	guildId: string;

	/**
	 * Settings before persistence, used to find destinations that were cleared or replaced.
	 */
	previous: DeepReadonly<RawGuildConfig>;

	/**
	 * Persisted settings whose remaining references prevent shared webhooks from being deleted.
	 */
	current: DeepReadonly<RawGuildConfig>;
}): Promise<void> {
	const { guildId } = data;
	const active = new Set(
		getWebhookDestinations(data.current)
			.flatMap(webhooksOf)
			.map(webhook => parseDiscordWebhookURL(webhook.url)?.id)
	);
	const removed = new Set<string>();

	for (const configured of getWebhookDestinations(data.previous).flatMap(webhooksOf)) {
		const credentials = parseDiscordWebhookURL(configured.url);

		if (!credentials || active.has(credentials.id) || removed.has(credentials.id)) continue;

		removed.add(credentials.id);

		try {
			const webhook = await client.fetchWebhook(credentials.id).catch(error => {
				if (isDiscordNotFoundError(error)) return null;
				throw error;
			});

			if (webhook) {
				if (
					webhook.guildId !== guildId ||
					webhook.channelId !== configured.channel_id ||
					(webhook.applicationId !== client.applicationId &&
						webhook.user?.id !== client.user?.id)
				)
					continue;

				await client.deleteWebhook(webhook.id).catch(error => {
					if (!isDiscordNotFoundError(error)) throw error;
				});
			}

			const key = webhookCacheKey(guildId, configured.channel_id);

			await dashboardRedis?.eval(
				"local value = redis.call('GET', KEYS[1]); if value and string.find(cjson.decode(value).url, ARGV[1], 1, true) then return redis.call('DEL', KEYS[1]) end return 0",
				1,
				key,
				`/webhooks/${credentials.id}/`
			);
		} catch (error) {
			captureError(error, "Delete an unused dashboard webhook.", {
				guildId,
				channelId: configured.channel_id
			});
		}
	}
}

/**
 * Gathers a guild's tier, grants, record counts, and storage usage for the dashboard.
 *
 * @param guildId The guild.
 * @returns The guild's plan.
 */
export async function getPlan(guildId: Snowflake): Promise<DashboardPlan> {
	const [
		state,
		grants,
		reports,
		banRequests,
		transcripts,
		media,
		detection,
		messages,
		links,
		profiles
	] = await Promise.all([
		TierManager.getState(guildId),
		TierManager.getActiveGrants(guildId),
		countRows("MessageReport", guildId, MessageReportStatus.Pending),
		countRows("BanRequest", guildId, BanRequestStatus.Pending),
		StorageUsage.get(guildId, UsageKind.Transcripts),
		StorageUsage.get(guildId, UsageKind.Media),
		StorageUsage.get(guildId, UsageKind.Detection),
		MessageManager.usage(guildId).catch((error: unknown) => {
			captureError(error, "Could not read a guild's message cache usage.", {
				guild_id: guildId
			});
			return null;
		}),
		AltLinkManager.store.count(guildId),
		countProfiles(guildId)
	]);

	return {
		tier: state.tier,
		tierName: tierName(state.tier),
		limits: describeLimits(state.limits),
		grants: grants.map(grant => ({
			id: grant.id,
			tier: grant.tier,
			source: grant.source,
			createdAt: grant.created_at.toISOString(),
			expiresAt: grant.expires_at?.toISOString() ?? null
		})),
		records: {
			open_message_reports: reports,
			pending_ban_requests: banRequests,
			account_links: links,
			account_fingerprints: profiles
		},
		storage: {
			messages: messages && {
				bytes: messages.bytes,
				oldestCreatedAt:
					messages.oldestCreatedAt === null
						? null
						: new Date(messages.oldestCreatedAt).toISOString(),
				isFull: messages.fullSince !== null && messages.fullUntil === null
			},
			transcripts: { bytes: transcripts },
			media: { bytes: media },
			detection: { bytes: detection }
		}
	};
}

/**
 * Describes a guild's limits, with the next tier that raises each one.
 *
 * @param limits The guild's limits.
 * @returns The limits, by key.
 */
function describeLimits(limits: ServerLimits): Record<string, DashboardLimit> {
	return Object.fromEntries(
		(Object.keys(TIER_LIMITS) as TierLimitKey[]).map(key => {
			const definition = TIER_LIMITS[key];
			const value = limits[key];
			const higher = tierAbove(key, value);

			return [
				key,
				{
					kind: definition.kind,
					label: definition.label,
					unit: definition.unit,
					value,
					upgrade:
						higher === null
							? null
							: { tierName: tierName(higher), value: tierLimit(key, higher) }
				}
			];
		})
	);
}

/**
 * Counts a guild's rows with one status.
 *
 * @param table The table.
 * @param guildId The guild.
 * @param status The status to count.
 * @returns How many rows have the status.
 */
async function countRows(
	table: "MessageReport" | "BanRequest",
	guildId: Snowflake,
	status: string
): Promise<number> {
	const row = await database
		.selectFrom(table)
		.select(eb => eb.fn.countAll<string>().as("count"))
		.where("guild_id", "=", guildId)
		.where("status", "=", status as never)
		.executeTakeFirstOrThrow();

	return Number(row.count);
}

/**
 * Counts the members whose profiles a server keeps fingerprints of.
 *
 * @param guildId The server.
 * @returns How many.
 */
async function countProfiles(guildId: Snowflake): Promise<number> {
	const row = await database
		.selectFrom("DetectionProfile")
		.select(eb => eb.fn.countAll<string>().as("count"))
		.where("guild_id", "=", guildId)
		.executeTakeFirstOrThrow();

	return Number(row.count);
}

/**
 * Shows what a key grants without redeeming it.
 *
 * @param context The authorized guild and its configuration.
 * @param request The key.
 * @returns What the key grants, or null when it can't be redeemed.
 */
export async function previewKey(
	context: DashboardContext,
	request: RequestOutput<typeof rpcRequestKeyPreview>
): Promise<ResponseInput<typeof rpcRequestKeyPreview>> {
	const key = await TierManager.findRedeemableKey(request.code);
	if (!key) return null;

	return {
		tier: key.tier,
		tierName: tierName(key.tier as TierId),
		durationMs: key.grant_duration_ms === null ? null : Number(key.grant_duration_ms),
		currentTier: context.config.tier
	};
}

/**
 * Redeems a key for the guild and reloads its configuration with the new tier.
 *
 * @param context The authorized guild and user.
 * @param request The key.
 * @returns The grant the key made, or null when it can't be redeemed.
 */
export async function redeemKey(
	context: DashboardContext,
	request: RequestOutput<typeof rpcRequestRedeemKey>
): Promise<ResponseInput<typeof rpcRequestRedeemKey>> {
	const grant = await TierManager.redeemKey(request.code, context.guild.id, context.actor);
	if (!grant) return null;

	ConfigManager.invalidateGuildConfig(context.guild.id);

	return {
		tier: grant.tier,
		tierName: tierName(grant.tier as TierId),
		expiresAt: grant.expires_at?.toISOString() ?? null
	};
}

/**
 * Makes sure someone accepted the warning before a server saves files as evidence, and records
 * who and when itself. Only the version comes from the dashboard.
 *
 * @param next The settings being saved, whose acceptance is replaced.
 * @param current The saved settings.
 * @param actorId Who is saving.
 * @throws DashboardError when it's on and nobody accepted the warning as it is now.
 */
export function recordMediaAcceptance(
	next: RawGuildConfig,
	current: DeepReadonly<RawGuildConfig>,
	actorId: string
): void {
	const settings = next.infractions.media_evidence;
	const { version } = MEDIA_EVIDENCE_WARNING;
	const sent = settings.acceptance;

	settings.acceptance = current.infractions.media_evidence.acceptance;
	if (!settings.enabled || settings.acceptance?.version === version) return;

	if (sent?.version !== version)
		throw new DashboardError(
			"Accept the warning for saving files as evidence, under Moderation > Punishments, then save again."
		);

	settings.acceptance = { version, user_id: actorId, accepted_at: Date.now() };
}

/**
 * Reads the saved configuration, its revision and the guild's plan.
 *
 * @param context The authorized guild and its configuration.
 * @returns The configuration document and plan.
 */
export async function getConfig(
	context: DashboardContext
): Promise<ResponseInput<typeof rpcRequestConfig>> {
	return {
		config: context.config.data,
		revision: createConfigHash(context.config.data),
		plan: await getPlan(context.guild.id),
		hasOpenAI: Boolean(env.OPENAI_API_KEY),
		hasAccountKey: Boolean(env.ACCOUNT_HASH_KEY),
		// A switch on here alone reads nothing: the relay must be passing statuses on too.
		readsStatuses: await StatusManager.isRelayAsking().catch(() => false),
		...(ConfigManager.global.detection.statuses && {
			unreadStatuses: await StatusManager.unreadStatuses(context.guild.id).catch(
				() => undefined
			)
		})
	};
}

/**
 * Saves a validated configuration under its revision lock, rechecking access before persistence.
 *
 * @param context The authorized guild, actor, worker services, and absolute deadline.
 * @param input The complete candidate configuration and revision that the editor loaded.
 * @returns The persisted configuration and its updated revision.
 * @throws DashboardError for stale revisions, invalid input, revoked access, or a busy save lock.
 */
export async function saveConfig(
	context: DashboardContext,
	input: RequestOutput<typeof rpcRequestSaveConfig>
): Promise<ResponseInput<typeof rpcRequestSaveConfig>> {
	const { guild, actor } = context;
	// Dashboard calls only arrive when the dashboard's Redis is configured.
	const redis = dashboardRedis!;

	const guildId = guild.id;
	const lock = `repaint:dashboard:save:${guildId}`;
	const lockToken = randomUUID();

	if (!(await redis.set(lock, lockToken, "PX", 120_000, "NX"))) {
		throw new DashboardError("This server is already being saved. Try again shortly.");
	}

	try {
		const latest = await ConfigManager.getGuildConfig(guildId, true);
		const latestRevision = createConfigHash(latest.data);

		if (input.revision !== latestRevision) {
			throw new DashboardError(
				"Configuration changed in another session. Reload before saving."
			);
		}

		const parsed = GuildConfigSchema.safeParse(input.config);
		if (!parsed.success) throw new DashboardError("The supplied configuration is invalid.");

		const next = parsed.data;
		const [limitIssue] = checkTierLimits(next, latest.limits, latest.data as RawGuildConfig);

		if (limitIssue) throw new DashboardError(limitIssue.message);

		const [dictionaryIssue] = findDictionaryIssues(next);
		if (dictionaryIssue) throw new DashboardError(dictionaryIssue.message);

		const patternProblem = findAltPatternProblem(next.detection.alt_patterns);
		if (patternProblem) throw new DashboardError(patternProblem);

		const pluginProblem = pluginSaveProblem(
			latest.data.detection,
			next.detection,
			ConfigManager.global.plugins.apps
		);
		if (pluginProblem) throw new DashboardError(pluginProblem);
		const latestAccess = await checkDashboardAccess({
			guild,
			userId: actor,
			config: latest.data.dashboard,
			fresh: true
		});

		if (!latestAccess.allowed) {
			throw new DashboardError("Your dashboard access has been revoked.");
		}

		try {
			assertDashboardGrants({
				canManageAccess: latestAccess.canManageAccess,
				current: latest.data.dashboard,
				next: next.dashboard
			});
		} catch {
			throw new DashboardError(
				"Only the server owner and administrators can change dashboard access or what saving settings requires."
			);
		}

		// A developer helping out needn't be in the server, let alone have its permissions.
		if (!latestAccess.isDeveloper)
			await assertEditorMaySave({ guild, actorId: actor, current: latest.data, next });
		recordMediaAcceptance(next, latest.data, actor);

		// Only a newly chosen alert channel is checked here, so a channel that stops being
		// age-restricted doesn't block unrelated settings. Using it is checked every time.
		const alerts = next.detection.alerts.webhook;
		const savedAlerts = latest.data.detection.alerts.webhook;

		if (
			alerts &&
			(alerts.url !== savedAlerts?.url || alerts.channel_id !== savedAlerts.channel_id)
		) {
			const state = await AlertChannelManager.check(guildId, alerts, { fresh: true });

			if (state.status === "paused")
				throw new DashboardError(
					state.problem === "not_age_restricted"
						? ALERT_CHANNEL_NOT_RESTRICTED
						: state.problem === "not_owned"
							? "Repaint didn't create that webhook, so alerts couldn't carry review buttons. Choose the alert channel from the list and save."
							: "Repaint couldn't confirm the AI Auto Moderation alert channel. Choose it again and save."
				);
		}

		if (context.expiresAt <= Date.now())
			throw new DashboardError("This save request expired. Reload before retrying.");

		const config = await ConfigManager.setGuildConfig(guildId, next);

		for (const change of pluginChanges(
			latest.data.detection.plugins,
			config.data.detection.plugins
		))
			AuditLog.record({ guildId, actor: byModerator(actor), ...change });

		// A disconnected app's keys stop at once.
		for (const appId of disconnectedApps(
			latest.data.detection.plugins,
			config.data.detection.plugins
		))
			await PluginManager.store.disconnect(guildId, appId);

		await deleteUnusedWebhooks({
			guildId,
			previous: latest.data,
			current: config.data
		});

		log.info(
			{
				component: "dashboard",
				guildId,
				userId: actor,
				isDeveloper: latestAccess.isDeveloper ?? false
			},
			"Guild configuration saved."
		);

		return {
			config: config.data,
			revision: createConfigHash(config.data)
		};
	} finally {
		await redis.eval(
			"if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
			1,
			lock,
			lockToken
		);
	}
}

/**
 * Downloads the bot's avatar for a new webhook, so Repaint's webhooks look like the bot.
 *
 * @returns The avatar as a data URI, or null when Discord's CDN doesn't return it.
 */
export async function fetchBotAvatar(): Promise<string | null> {
	const user = client.user!;
	// A large PNG: the CDN's default WebP loses the avatar's transparency and detail.
	const avatarURL = user.avatar
		? client.rest.cdn.avatar(user.id, user.avatar, { extension: "png", size: 512 })
		: user.displayAvatarURL();
	const avatar = await fetch(avatarURL, { signal: AbortSignal.timeout(5_000) });

	if (!avatar.ok) return null;

	const image = Buffer.from(await avatar.arrayBuffer()).toString("base64");
	return `data:${avatar.headers.get("content-type")};base64,${image}`;
}

/**
 * Reuses the bot's channel webhook or creates one with its avatar, subject to Discord's limit.
 *
 * @param context The authorized guild, worker clients, and request deadline.
 * @param input The selected text or announcement channel belonging to the guild.
 * @returns The webhook's channel ID and execution URL, including its backend-only token.
 * @throws DashboardError for invalid channels, exhausted webhook slots, or provisioning conflicts.
 */
export async function createWebhook(
	context: DashboardContext,
	input: RequestOutput<typeof rpcRequestCreateWebhook>
): Promise<ResponseInput<typeof rpcRequestCreateWebhook>> {
	const { guild } = context;
	// Dashboard calls only arrive when the dashboard's Redis is configured.
	const redis = dashboardRedis!;

	const guildId = guild.id;
	const channel = client.state.channels.peek(input.channelId);

	if (!channel?.isGuildBased() || channel.guildId !== guildId || ![0, 5].includes(channel.type))
		throw new DashboardError(
			"Choose a text or announcement channel belonging to this guild."
		);

	// A webhook, saved before or new, is only handed to someone who could make one there.
	if (!context.access.isDeveloper)
		await assertEditorMayCreateWebhook({
			guild,
			config: context.config.data,
			actorId: context.actor,
			channelId: channel.id
		});

	// Checked before a remembered webhook is reused, since a channel can stop being restricted.
	if (input.ageRestricted && !("nsfw" in channel && channel.nsfw))
		throw new DashboardError(ALERT_CHANNEL_NOT_RESTRICTED);

	const key = webhookCacheKey(guildId, channel.id);
	// A remembered webhook may be one Repaint's application doesn't own, which alerts can't use.
	const retained = input.ageRestricted ? null : await redis.get(key);

	if (retained) {
		return JSON.parse(retained);
	}

	const lock = `${key}:lock`;
	const lockToken = randomUUID();

	if (!(await redis.set(lock, lockToken, "PX", 30_000, "NX"))) {
		throw new DashboardError("A webhook is being configured. Try again shortly.");
	}

	try {
		const webhooks = await client.fetchChannelWebhooks(channel.id);
		const existing = [...webhooks.values()].find(
			webhook =>
				(webhook.applicationId === client.applicationId ||
					// Review buttons only work on a webhook Repaint's application owns.
					(!input.ageRestricted && webhook.user?.id === client.user?.id)) &&
				webhook.token
		);

		let webhook = existing;

		if (!webhook) {
			if (webhooks.size >= 15)
				throw new DashboardError(
					"This channel already has 15 webhooks. Remove an unused webhook or choose another channel."
				);

			const avatar = await fetchBotAvatar();

			if (!avatar) throw new DashboardError("The bot's avatar could not be downloaded.");

			if (context.expiresAt <= Date.now())
				throw new DashboardError(
					"The webhook request expired. Reload before retrying."
				);

			webhook = await client.createChannelWebhook(channel.id, { name: "Repaint", avatar });
		}

		if (!webhook.token) throw new DashboardError("Discord did not provide a webhook token.");

		const value = {
			channel_id: channel.id,
			url: `https://discord.com/api/webhooks/${webhook.id}/${webhook.token}`
		};

		await redis.set(key, JSON.stringify(value), "EX", 86_400);
		return value;
	} finally {
		await redis.eval(
			"if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
			1,
			lock,
			lockToken
		);
	}
}
