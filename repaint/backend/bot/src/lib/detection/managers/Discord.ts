import { PermissionFlagsBits } from "@discordjs/core";
import { InfractionAction, DetectionActionType, DetectionCase } from "@repaint/database";
import { PermanentExpirationRegex, parseDuration } from "@repaint/utils";
import { Channel, Member, User } from "@repaint/discord-core";
import { serverSignalKinds } from "@repaint/config";
import { ResponseRenderResult } from "@repaint/responses";
import { AlertChannels, AlertSources, buildAlert } from "@lib/detection/Alerts.js";
import { isDiscordNotFoundError, parseDiscordWebhookURL, captureError } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";
import {
	ActionDiscord,
	LiftResult,
	Punishment,
	PunishResult,
	ForeignChannelError,
	findGuildChannel,
	DetectionExecutor
} from "@lib/detection/Executor.js";
import {
	AlertWebhooks,
	AlertPublisher,
	AlertFault,
	AlertRender,
	PAUSE_REASONS
} from "@lib/detection/AlertPublisher.js";
import { CachedChannel } from "@lib/detection/Facts.js";
import { MediaReference, linkableMedia } from "@lib/detection/content/Media.js";
import { AutomaticInfractions } from "@lib/infractions/Automatic.js";
import { undoInfractionPunishment, PUNISHMENT_PERMISSIONS } from "@lib/infractions/Punishments.js";
import { MessageDeletionGuard, MessageDeletions } from "@lib/MessageDeletions.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { MessageManager } from "@lib/Messages.js";
import { attributedLabel } from "@lib/plugins/Store.js";
import { sendLog } from "@lib/Logging.js";
import ActionQueue, { ActionOutcome } from "@lib/detection/ActionQueue.js";
import { DetectionReview, ReviewDependencies } from "@lib/detection/Review.js";
import Settlement from "@lib/detection/Settlement.js";
import { DetectionDependencies } from "@lib/detection/Types.js";
import { AuditLog } from "@lib/AuditLog.js";
import { GuildConfig } from "@config/GuildConfig.js";

/**
 * Every server's AI Auto Moderation alert channel, as Discord has it.
 */
export const AlertChannelManager = new AlertChannels({
	fetchWebhook: async url => {
		const credentials = parseDiscordWebhookURL(url);

		if (!credentials) return null;

		try {
			const webhook = await client.fetchWebhook(credentials.id, {
				token: credentials.token
			});

			return {
				guildId: webhook.guildId,
				channelId: webhook.channelId ?? "",
				applicationId: webhook.applicationId
			};
		} catch (error) {
			if (isDiscordNotFoundError(error)) return null;

			throw error;
		}
	},
	channel: channelId => {
		const channel = client.state.channels.peek(channelId);

		return channel?.isGuildBased() && "nsfw" in channel
			? { guildId: channel.guildId, nsfw: Boolean(channel.nsfw) }
			: null;
	},
	applicationId: () => client.applicationId,
	now: () => Date.now()
});

/**
 * Why Discord's audit log says a message was deleted.
 */
const DELETION_REASON = "AI Auto Moderation";

/**
 * The permissions deleting a message in a channel needs.
 */
const DELETE_PERMISSIONS = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ManageMessages;

/**
 * What a failed request was trying to do, for the Error Log.
 */
interface RefusalContext {
	/** The server. */
	readonly guildId: string;

	/** What Repaint was doing. */
	readonly operation: string;

	/** The channel it was in, if any. */
	readonly channelId?: string;

	/** Who it was about, if anyone. */
	readonly targetId?: string;
}

/**
 * Gets one of a server's own channels, from the cache or Discord.
 *
 * @param guildId The server.
 * @param channelId The channel.
 * @returns The channel.
 * @throws ForeignChannelError For any other channel, and Discord's own errors.
 */
export function fetchServerChannel(guildId: string, channelId: string): Promise<Channel> {
	return findGuildChannel(guildId, channelId, id => client.fetchChannel(id));
}

/**
 * Gets a channel's type and parent from the bot's cache.
 *
 * @param channelId The channel.
 * @returns What's held, or undefined when the cache doesn't hold it.
 */
export function cachedChannel(channelId: string): CachedChannel | undefined {
	const channel = client.state.channels.peek(channelId);

	return channel?.isGuildBased()
		? { type: channel.type, parentId: channel.parentId }
		: undefined;
}

/**
 * Gets a member as Discord has them.
 *
 * @param guildId The server.
 * @param userId The user.
 * @returns The member, or null when they aren't in the server.
 */
export function findMember(guildId: string, userId: string): Promise<Member | null> {
	return client.fetchGuildMember(guildId, userId).catch((error: unknown) => {
		if (isDiscordNotFoundError(error)) return null;

		throw error;
	});
}

/**
 * Checks whether members may all delete messages in one of the server's channels.
 *
 * @param guildId The server.
 * @param channelId The channel.
 * @param members The members.
 * @returns Whether they all may.
 */
export async function canAllDelete(
	guildId: string,
	channelId: string,
	members: readonly Member[]
): Promise<boolean> {
	let channel: Channel;

	try {
		channel = await fetchServerChannel(guildId, channelId);
	} catch (error) {
		const status = statusOf(error);

		if (status === 403 || status === 404) return false;

		throw error;
	}

	if (!channel.isGuildBased()) return false;

	return members.every(member => member.permissionsIn(channel).has(DELETE_PERMISSIONS));
}

/**
 * Gets the files a flagged message holds now, for its alert to link. It's read from Discord, since
 * the links Discord gives out expire.
 *
 * @param guildId The server.
 * @param channelId The message's channel.
 * @param messageId The message.
 * @returns The files, or null when the message is gone or can't be read.
 */
export async function fetchMessageFiles(
	guildId: string,
	channelId: string,
	messageId: string
): Promise<readonly MediaReference[] | null> {
	try {
		await fetchServerChannel(guildId, channelId);

		return linkableMedia(
			await client.fetchChannelMessage(channelId, messageId, { force: true })
		);
	} catch (error) {
		const status = statusOf(error);

		if (!(error instanceof ForeignChannelError) && status !== 403 && status !== 404)
			captureError(error, "Could not read a flagged message for its alert.", {
				guild_id: guildId
			});

		return null;
	}
}

/**
 * Carries out what AI Auto Moderation's executor and reviews ask of Discord.
 */
export const DETECTION_ACTION_DISCORD: ActionDiscord = {
	claimDeletion: (guildId, channelId, messageId) => {
		const reservation = MessageDeletionGuard.reserve({
			guildId,
			channelId,
			messageIds: [messageId]
		});

		return isDeleted => MessageDeletionGuard.finish({ reservation, handled: isDeleted });
	},

	deleteMessage: (guildId, channelId, messageId) =>
		reportingRefusals(
			{ guildId, channelId, operation: "Delete a message AI Auto Moderation flagged." },
			async () => {
				await fetchServerChannel(guildId, channelId);
				await client.deleteChannelMessage(channelId, messageId, {
					reason: DELETION_REASON
				});
			}
		),

	markDeleted: (guildId, messageId) => MessageManager.markDeleted(guildId, [messageId]),

	punish: punishment =>
		reportingRefusals(
			{
				guildId: punishment.guildId,
				targetId: punishment.userId,
				operation: `${punishment.action} a member for AI Auto Moderation.`
			},
			() => punish(punishment)
		),

	lift: (infraction, reason) =>
		reportingRefusals(
			{
				guildId: infraction.guild_id,
				targetId: infraction.target_id,
				operation: "Undo AI Auto Moderation's punishment after a false positive."
			},
			async (): Promise<LiftResult> => {
				const executor = await client.fetchGuildMember(
					infraction.guild_id,
					client.user.id
				);
				const config = await ConfigManager.getGuildConfig(infraction.guild_id);
				const result = await undoInfractionPunishment(
					infraction,
					executor,
					reason,
					config
				);

				// A running mute of someone who left can't be lifted until they're back.
				return result === "member_left" ? "unsupported" : result;
			}
		)
};

/**
 * Posts, edits, and deletes alerts through the server's alert webhook.
 */
export const DETECTION_ALERT_WEBHOOKS: AlertWebhooks = {
	post: async (webhook, body) => {
		const { id, token } = credentials(webhook.url);
		const message = await client.executeWebhook(id, token, { ...body, wait: true });

		return { messageId: message.id };
	},
	edit: async (webhook, messageId, body) => {
		const { id, token } = credentials(webhook.url);

		await client.editWebhookMessage(id, token, messageId, body);
	},
	remove: async (webhook, messageId) => {
		const { id, token } = credentials(webhook.url);

		await client.deleteWebhookMessage(id, token, messageId);
	}
};

/**
 * Punishes through the same path as AutoMod. Someone who left can still be banned.
 *
 * @param punishment The punishment.
 * @returns How it went.
 * @throws TypeError When its duration can't be read.
 */
async function punish(punishment: Punishment): Promise<PunishResult> {
	const { guildId, userId, action, duration, reason, actor } = punishment;
	const config = await ConfigManager.getGuildConfig(guildId);
	let target: Member | User | null = await findMember(guildId, userId);

	if (!target) {
		if (action !== InfractionAction.Ban) return { status: "member_left" };
		if (await isBanned(guildId, userId)) return { status: "already_banned" };

		target = await client.fetchUser(userId);
	}

	const isPermanent =
		action === InfractionAction.Kick ||
		duration === null ||
		PermanentExpirationRegex.test(duration);
	const milliseconds = isPermanent || duration === null ? null : parseDuration(duration);

	if (!isPermanent && !milliseconds) throw new TypeError(`Unreadable duration "${duration}".`);
	if (action === InfractionAction.Mute && !milliseconds)
		throw new TypeError("A mute needs a duration.");

	const infraction = await AutomaticInfractions.issueAutomaticInfraction({
		target,
		action,
		reason,
		expiresAt: milliseconds ? new Date(Date.now() + milliseconds) : null,
		config,
		actor
	});

	return infraction ? { status: "issued", infractionId: infraction.id } : { status: "immune" };
}

/**
 * Checks whether a user is banned from a server.
 *
 * @param guildId The server.
 * @param userId The user.
 * @returns Whether they're banned.
 */
async function isBanned(guildId: string, userId: string): Promise<boolean> {
	try {
		await client.fetchGuildBan(guildId, userId);

		return true;
	} catch (error) {
		if (isDiscordNotFoundError(error)) return false;

		throw error;
	}
}

/**
 * Runs a request, putting a refusal Discord gave in the server's Error Log, where admins can fix
 * it.
 *
 * @param context What the request was for.
 * @param work The request.
 * @returns Its result.
 */
async function reportingRefusals<Result>(
	context: RefusalContext,
	work: () => Promise<Result>
): Promise<Result> {
	try {
		return await work();
	} catch (error) {
		// A channel that isn't the server's is nothing the server could fix.
		if (!(error instanceof ForeignChannelError) && statusOf(error) === 403)
			BotErrorManager.record({ code: "50013", ...context });

		throw error;
	}
}

/**
 * Reads a saved alert webhook's ID and token.
 *
 * @param url The webhook's URL.
 * @returns Its ID and token.
 * @throws TypeError When the URL isn't a webhook's.
 */
function credentials(url: string): { readonly id: string; readonly token: string } {
	const parsed = parseDiscordWebhookURL(url);

	if (!parsed) throw new TypeError("The alert webhook URL can't be read.");

	return parsed;
}

/**
 * Reads an error's HTTP status.
 *
 * @param error What was thrown.
 * @returns The status, if it has one.
 */
function statusOf(error: unknown): unknown {
	return typeof error === "object" && error !== null && "status" in error ? error.status : null;
}

/**
 * What a log entry says where an alert would show flagged content. Logs never hold any.
 */
const NO_CONTENT = "Not shown in logs.";

/**
 * What delivery needs from the rest of AI Auto Moderation.
 */
export interface DeliveryDependencies {
	/** The database, clock, and signal kinds. */
	readonly detection: DetectionDependencies;

	/** The action queue. */
	readonly actions: ActionQueue;

	/** Applies a verdict, as the server's settings have it. */
	readonly review: ReviewDependencies<Member>["review"];
}

/**
 * AI Auto Moderation's actions, alerts, and reviews in the bot: the executor that carries out
 * actions, the alerts and log entries that show cases, what moderators do from alerts, and the
 * settling that follows every change. It gives each the bot's clients and the server's settings.
 */
export class DetectionDelivery {
	/**
	 * Posts and updates alerts.
	 */
	public readonly publisher: AlertPublisher;

	/**
	 * Runs what's waiting and updates alerts after changes.
	 */
	public readonly settlement: Settlement;

	/**
	 * What moderators do from alerts.
	 */
	public readonly review: DetectionReview<Member>;

	/**
	 * What building an alert reads.
	 */
	private readonly _sources: AlertSources;

	/**
	 * What delivery needs from the rest of AI Auto Moderation.
	 */
	private readonly _dependencies: DeliveryDependencies;

	/**
	 * @param dependencies What delivery needs from the rest of AI Auto Moderation.
	 */
	public constructor(dependencies: DeliveryDependencies) {
		const { detection, actions } = dependencies;
		const onError = (error: unknown, guildId: string): void => {
			captureError(error, "Could not finish AI Auto Moderation's work for a case.", {
				guild_id: guildId
			});
		};

		this._dependencies = dependencies;
		this._sources = {
			database: detection.database,
			kindLabel: (guildId, kind) => this._kindLabel(guildId, kind),
			messageFiles: fetchMessageFiles
		};
		this.publisher = new AlertPublisher({
			...this._sources,
			now: () => detection.now(),
			settings: async guildId => {
				const { alerts } = (await ConfigManager.getGuildConfig(guildId)).data.detection;

				return {
					webhook: alerts.webhook,
					mentionRoles: alerts.mention_roles,
					mentionAgain: alerts.mention_again
				};
			},
			checkChannel: (guildId, webhook) => AlertChannelManager.check(guildId, webhook),
			forgetChannel: (guildId, channelId) =>
				AlertChannelManager.invalidate(guildId, channelId),
			webhooks: DETECTION_ALERT_WEBHOOKS,
			render: async (guildId, request) =>
				renderAlert(await ConfigManager.getGuildConfig(guildId), request),
			report: (guildId, fault) => report(guildId, fault),
			onError
		});
		this.settlement = new Settlement({
			database: detection.database,
			actions,
			executor: new DetectionExecutor({
				database: detection.database,
				now: () => detection.now(),
				discord: DETECTION_ACTION_DISCORD,
				cooldownMs: async guildId =>
					(await ConfigManager.getGuildConfig(guildId)).data.detection
						.punishment_cooldown_ms,
				kindLabel: this._sources.kindLabel,
				audit: event => AuditLog.record(event),
				publish: (action, detectionCase) =>
					action.type === DetectionActionType.Log
						? this._log(detectionCase)
						: this.publisher.publish(action.guild_id, detectionCase.id),
				// Loaded when it's needed, since scanning is built on detection.
				ask: async (action, detectionCase) =>
					(
						await import("@lib/detection/managers/ContentAnalysisManager.js")
					).ContentAnalysisManager.ask(action, detectionCase),
				onError
			}),
			publisher: this.publisher,
			isEnabled: async guildId =>
				(await ConfigManager.getGuildConfig(guildId)).data.detection.enabled,
			onError
		});
		this.review = new DetectionReview<Member>({
			detection,
			discord: DETECTION_ACTION_DISCORD,
			canReview: async (guildId, member) =>
				canReviewCases(member, await ConfigManager.getGuildConfig(guildId)),
			review: dependencies.review,
			settle: (guildId, caseId) => this.settlement.settle(guildId, { changed: [caseId] }),
			audit: event => AuditLog.record(event),
			canDeleteIn: async (guildId, member, channelId) =>
				canAllDelete(guildId, channelId, [
					member,
					await client.fetchGuildMember(guildId, client.user.id)
				]),
			canPunish: async (guildId, member, action, surface) => {
				const config = await ConfigManager.getGuildConfig(guildId);

				// No command runs from the dashboard, so its Discord permission stands in.
				return surface === "dashboard"
					? member.permissions.has(
							PUNISHMENT_PERMISSIONS[action]?.flag ??
								PermissionFlagsBits.Administrator
						)
					: config.canExecuteApplicationCommand(member, action.toLowerCase());
			},
			onError
		});
	}

	/**
	 * Updates alerts after messages were deleted, in servers that post them.
	 *
	 * @param guildId The server.
	 * @param messageIds The deleted messages.
	 * @returns A promise that resolves once their alerts are settled.
	 */
	public async messagesDeleted(guildId: string, messageIds: readonly string[]): Promise<void> {
		const config = await ConfigManager.getGuildConfig(guildId);

		if (config.data.detection.alerts.webhook)
			await this.settlement.messagesDeleted(guildId, messageIds);
	}

	/**
	 * Records flagged messages deleted in Discord, not through Repaint, on their open cases.
	 *
	 * @param guildId The server.
	 * @param channelId The channel the messages were in.
	 * @param messageIds The deleted messages Repaint didn't delete.
	 * @param isBulk Whether Discord reported a bulk deletion.
	 * @param deletedAt When Repaint heard of it, in milliseconds since the epoch.
	 * @returns A promise that resolves once they're recorded.
	 */
	public async messagesDeletedOutside(
		guildId: string,
		channelId: string,
		messageIds: readonly string[],
		isBulk: boolean,
		deletedAt: number
	): Promise<void> {
		const config = await ConfigManager.getGuildConfig(guildId);

		if (!config.data.detection.alerts.webhook) return;

		await this.review.recordOutsideDeletions(
			guildId,
			channelId,
			messageIds,
			(messageId, authorId) =>
				MessageDeletions.attribute({
					guildId,
					channelId,
					messageId,
					authorId,
					deletedAt,
					isBulk
				})
		);
	}

	/**
	 * Checks the alert channel right away when Discord says it, or its webhooks, changed.
	 *
	 * @param guildId The server.
	 * @param channelId The channel that changed.
	 * @returns A promise that resolves once it's checked.
	 */
	public async channelChanged(guildId: string, channelId: string): Promise<void> {
		const config = await ConfigManager.getGuildConfig(guildId);

		if (config.data.detection.alerts.webhook?.channel_id === channelId)
			await this.publisher.checkChannelNow(guildId);
	}

	/**
	 * Gets the name a server knows a signal kind by.
	 *
	 * @param guildId The server.
	 * @param kind The kind.
	 * @returns Its name, or the kind itself when the server doesn't know it.
	 */
	private async _kindLabel(guildId: string, kind: string): Promise<string> {
		const config = await ConfigManager.getGuildConfig(guildId);
		const kinds = serverSignalKinds(
			this._dependencies.detection.kinds,
			config.data.detection,
			config.limit("custom_signals"),
			config.limit("plugin_apps")
		);
		const definition = kinds.get(kind);

		return definition
			? attributedLabel(
					definition,
					config.data.detection.plugins.apps,
					ConfigManager.global.plugins.apps
				)
			: kind;
	}

	/**
	 * Writes a case's log entry, which never holds flagged text.
	 *
	 * @param detectionCase The case.
	 * @returns How it went.
	 */
	private async _log(detectionCase: DetectionCase): Promise<ActionOutcome> {
		const config = await ConfigManager.getGuildConfig(detectionCase.guild_id);

		if (!config.data.logging.detection.webhooks.length) return leftOut("no_log_channel");

		const { variables } = await buildAlert(this._sources, detectionCase, {
			mentions: null,
			withoutContent: NO_CONTENT
		});
		const logged = {
			detection_case_id: variables.detection_case_id,
			detection_flow_name: variables.detection_flow_name,
			detection_target: variables.detection_target,
			detection_signals: variables.detection_signals,
			detection_status: variables.detection_status,
			detection_score: variables.detection_score,
			detection_actions: variables.detection_actions
		};

		if (config.render("logging.detection_case", logged).status === "skipped")
			return leftOut("response_disabled");

		const messages = await sendLog({
			config,
			category: "detection",
			key: "logging.detection_case",
			variables: logged
		});

		return messages.length ? { ok: true } : { ok: false, errorCode: "log_not_sent" };
	}
}

/**
 * Checks whether a member may review AI Auto Moderation's cases: the server's owner and admins,
 * and its reviewer roles. Reviewing cases grants nothing else, such as reviewing reports.
 *
 * @param member The member.
 * @param config The server's configuration.
 * @returns Whether they may.
 */
export function canReviewCases(member: Member, config: GuildConfig): boolean {
	if (client.state.guilds.get(config.id)?.ownerId === member.id) return true;
	if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;

	const reviewerRoles = config.data.detection.reviewer_roles;

	return member.roles.some(roleId => reviewerRoles.includes(roleId));
}

/**
 * Renders one of AI Auto Moderation's alert responses.
 *
 * @param config The server's configuration.
 * @param request The response and its variables.
 * @returns The rendered response.
 */
function renderAlert(config: GuildConfig, request: AlertRender): ResponseRenderResult {
	return config.render(request.key, request.variables);
}

/**
 * Puts a failure a server can fix in its Error Log.
 *
 * @param guildId The server.
 * @param fault What went wrong.
 */
function report(guildId: string, fault: AlertFault): void {
	switch (fault.code) {
		case "detection_alert_channel":
			BotErrorManager.record({
				code: fault.code,
				guildId,
				operation: `Post AI Auto Moderation alerts. ${PAUSE_REASONS[fault.problem]}`
			});
			return;

		case "invalid_response":
			BotErrorManager.record({
				code: fault.code,
				guildId,
				responseKey: fault.responseKey,
				operation: "Render an AI Auto Moderation alert."
			});
			return;

		case "missing_permissions":
			BotErrorManager.record({
				code: "50013",
				guildId,
				operation: "Post an AI Auto Moderation alert."
			});
	}
}

/**
 * Builds the outcome of an action left undone on purpose.
 *
 * @param errorCode Why.
 * @returns The outcome.
 */
function leftOut(errorCode: string): ActionOutcome {
	return { ok: false, errorCode, isSkipped: true };
}
