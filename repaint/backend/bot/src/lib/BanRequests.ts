import { Snowflake, PermissionFlagsBits } from "@discordjs/core";
import {
	BanRequest,
	NewBanRequest,
	BanRequestStatus,
	InfractionAction,
	nextId
} from "@repaint/database";
import {
	ResponseRenderResult,
	ResponseRenderVariables,
	createBanRequestVariables,
	createInfractionVariables,
	createRequesterUserVariables,
	createReviewerMemberVariables,
	createTargetUserVariables
} from "@repaint/responses";
import { Member, Message, User } from "@repaint/discord-core";
import { DashboardAuditAction } from "@repaint/dashboard-contracts";
import { sql } from "kysely";
import { MaximumMuteDuration, timeoutUntil } from "@repaint/utils";
import { BY_REPAINT, byModerator, infractionEvent, AuditLog } from "@lib/AuditLog.js";
import {
	captureError,
	isDiscordNotFoundError,
	isNoMutualServerError,
	parseDiscordWebhookURL
} from "@lib/Utils.js";
import { renderAuditLogReason, InfractionManager } from "@lib/infractions/Infractions.js";
import { client, database } from "@root/Runtime.js";
import { sendLog } from "@lib/Logging.js";
import { hasRoleHierarchy, findMissingDiscordPermission } from "@lib/Permissions.js";
import { scheduleInfractionRemoval } from "@lib/infractions/Punishments.js";
import { editReviewMessage, formatNotifyMentions, prepareReviewPost } from "@lib/Reviews.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { InfractionActions } from "@lib/infractions/Management.js";
import { AutomaticInfractions } from "@lib/infractions/Automatic.js";
import { GuildConfig } from "@config/GuildConfig.js";

/**
 * Actions a moderator can take on a pending ban request.
 */
export const BanRequestReviewAction = {
	Accept: "accept",
	Deny: "deny",
	Disregard: "disregard"
} as const;

/**
 * A moderator action on a pending ban request.
 */
export type BanRequestReviewAction =
	(typeof BanRequestReviewAction)[keyof typeof BanRequestReviewAction];

/**
 * What the audit log calls each verdict on a ban request.
 */
const REVIEW_AUDIT_ACTIONS: Record<BanRequestReviewAction, DashboardAuditAction> = {
	[BanRequestReviewAction.Accept]: "ban_request_accepted",
	[BanRequestReviewAction.Deny]: "ban_request_denied",
	[BanRequestReviewAction.Disregard]: "ban_request_disregarded"
};

/**
 * The result of attempting to create a ban request.
 */
export type CreateBanRequestResult =
	| { readonly status: "created"; readonly request: BanRequest }
	| { readonly status: "existing"; readonly request: BanRequest }
	| { readonly status: "limit" }
	| { readonly status: "failed"; readonly requestId: number };

/**
 * Variables shared by final ban-request review messages.
 */
type BanRequestReviewVariables = ResponseRenderVariables<"ban_request.reviewed_accepted">;

const ReviewStatuses = {
	[BanRequestReviewAction.Accept]: BanRequestStatus.Accepted,
	[BanRequestReviewAction.Deny]: BanRequestStatus.Denied,
	[BanRequestReviewAction.Disregard]: BanRequestStatus.Disregarded
} as const;

const ReviewLabels = {
	[BanRequestReviewAction.Accept]: "Accepted",
	[BanRequestReviewAction.Deny]: "Denied",
	[BanRequestReviewAction.Disregard]: "Disregarded"
} as const;

const ReviewResponseKeys = {
	[BanRequestReviewAction.Accept]: "ban_request.accepted",
	[BanRequestReviewAction.Deny]: "ban_request.denied",
	[BanRequestReviewAction.Disregard]: "ban_request.disregarded"
} as const;

const ReviewMessageResponseKeys = {
	[BanRequestReviewAction.Accept]: "ban_request.reviewed_accepted",
	[BanRequestReviewAction.Deny]: "ban_request.reviewed_denied",
	[BanRequestReviewAction.Disregard]: "ban_request.reviewed_disregarded"
} as const;

export class BanRequestManager {
	/**
	 * Checks whether ban requests are turned on and have a channel to go to. Anything to do with
	 * ban requests checks this first.
	 *
	 * @param config The guild configuration.
	 * @returns Whether ban requests can be used.
	 */
	public static isConfigured(config: GuildConfig): boolean {
		return config.data.ban_requests.enabled && Boolean(config.data.ban_requests.webhook);
	}

	/**
	 * Creates and publishes a ban request.
	 *
	 * @param data The request data and response context.
	 * @returns The created request, an existing pending request, or a failed request ID.
	 */
	public static async createRequest(data: {
		guildId: Snowflake;
		target: User;
		targetMember: Member | null;
		requester: User;
		expiresAt: Date | null;
		reason: string | null;
		config: GuildConfig;
	}): Promise<CreateBanRequestResult> {
		// Given out before the transaction, so a request that fails afterwards can still be named.
		const requestId = await nextId(database, data.guildId, "BanRequest");
		const request = await database.transaction().execute(async transaction => {
			const lockKey = `${data.guildId}:${data.target.id}`;

			await sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(
				transaction
			);

			const existing = await transaction
				.selectFrom("BanRequest")
				.selectAll()
				.where("guild_id", "=", data.guildId)
				.where("target_id", "=", data.target.id)
				.where("status", "=", BanRequestStatus.Pending)
				.executeTakeFirst();

			if (existing) return { status: "existing" as const, request: existing };

			// One guild-wide lock keeps two new requests from both passing the pending request limit.
			await sql`select pg_advisory_xact_lock(hashtextextended(${`ban_requests:${data.guildId}`}, 0))`.execute(
				transaction
			);

			const pending = await transaction
				.selectFrom("BanRequest")
				.select(eb => eb.fn.countAll<string>().as("count"))
				.where("guild_id", "=", data.guildId)
				.where("status", "=", BanRequestStatus.Pending)
				.executeTakeFirstOrThrow();

			if (Number(pending.count) >= data.config.limit("pending_ban_requests"))
				return { status: "limit" as const };

			const values: NewBanRequest = {
				id: requestId,
				guild_id: data.guildId,
				target_id: data.target.id,
				requested_by: data.requester.id,
				expires_at: data.expiresAt,
				reason: data.reason
			};

			const created = await transaction
				.insertInto("BanRequest")
				.values(values)
				.returningAll()
				.executeTakeFirstOrThrow();

			return { status: "created" as const, request: created };
		});

		if (request.status === "existing" || request.status === "limit") return request;

		const webhook = parseDiscordWebhookURL(data.config.data.ban_requests.webhook?.url);

		if (!webhook) {
			await this._deletePendingRequest(request.request);
			return { status: "failed", requestId };
		}

		let targetTimedOut = false;
		let pending = request.request;

		if (
			data.config.data.ban_requests.automatically_timeout &&
			data.targetMember &&
			(!data.targetMember.communicationDisabledUntil ||
				data.targetMember.communicationDisabledUntil.getTime() <= Date.now())
		) {
			targetTimedOut = await client
				.editGuildMember(
					data.guildId,
					data.target.id,
					{
						communication_disabled_until: timeoutUntil(
							new Date(Date.now() + MaximumMuteDuration)
						)
					},
					{
						reason: renderAuditLogReason(
							data.config,
							"audit_log.ban_request_timeout",
							{
								...createBanRequestVariables(pending),
								...createRequesterUserVariables(data.requester)
							}
						)
					}
				)
				.then(() => true)
				.catch(error => {
					captureError(error, "Apply the temporary ban-request timeout.", {
						guildId: data.guildId,
						targetId: data.target.id
					});
					return false;
				});
		}

		if (targetTimedOut) {
			const updated = await database
				.updateTable("BanRequest")
				.set({ target_timed_out: true })
				.where("guild_id", "=", pending.guild_id)
				.where("id", "=", pending.id)
				.where("status", "=", BanRequestStatus.Pending)
				.returningAll()
				.executeTakeFirst();

			if (!updated) {
				await client
					.editGuildMember(data.guildId, data.target.id, {
						communication_disabled_until: null
					})
					.catch(error => {
						captureError(error, "Undo a ban-request timeout.", {
							guildId: data.guildId,
							targetId: data.target.id
						});
						return null;
					});

				return { status: "failed", requestId };
			}

			pending = updated;
		}

		const response = data.config.render("ban_request.review", {
			...createRequesterUserVariables(data.requester),
			...createTargetUserVariables(data.target),
			...createBanRequestVariables(pending),
			ban_request_notify_role_mentions: formatNotifyMentions(
				data.config.data.ban_requests.notify_roles
			)
		});

		if (response.status !== "ready") {
			if (targetTimedOut)
				await client
					.editGuildMember(data.guildId, data.target.id, {
						communication_disabled_until: null
					})
					.catch(error => {
						captureError(error, "Undo a ban-request timeout.", {
							guildId: data.guildId,
							targetId: data.target.id
						});
						return null;
					});

			await this._deletePendingRequest(pending);

			if (response.status === "invalid")
				BotErrorManager.record({
					code: "invalid_response",
					guildId: data.guildId,
					targetId: data.target.id,
					operation: "Render a ban-request review message.",
					responseKey: "ban_request.review"
				});

			return { status: "failed", requestId };
		}

		let messageId: Snowflake;

		try {
			const message = await client.executeWebhook(webhook.id, webhook.token, {
				...prepareReviewPost(response.body, data.config.data.ban_requests.notify_roles),
				wait: true
			});

			messageId = message.id;
		} catch (error) {
			captureError(error, "Send a ban-request review message.", {
				guildId: data.guildId,
				responseKey: "ban_request.review"
			});
			if (targetTimedOut)
				await client
					.editGuildMember(data.guildId, data.target.id, {
						communication_disabled_until: null
					})
					.catch(error => {
						captureError(error, "Undo a ban-request timeout.", {
							guildId: data.guildId,
							targetId: data.target.id
						});
						return null;
					});

			await this._deletePendingRequest(pending);
			return { status: "failed", requestId };
		}

		const published = await database
			.updateTable("BanRequest")
			.set({ review_message_id: messageId })
			.where("guild_id", "=", pending.guild_id)
			.where("id", "=", pending.id)
			.where("status", "=", BanRequestStatus.Pending)
			.returningAll()
			.executeTakeFirst();

		if (!published) {
			await client
				.deleteWebhookMessage(webhook.id, webhook.token, messageId)
				.catch(error => {
					captureError(error, "Undo a ban-request timeout.", {
						guildId: data.guildId,
						targetId: data.target.id
					});
					return null;
				});

			return { status: "failed", requestId };
		}

		return { status: "created", request: published };
	}

	/**
	 * Checks whether a member may review ban requests. Only the configured reviewer roles grant
	 * access; Discord permissions such as Ban Members don't.
	 *
	 * @param member The member whose access should be checked.
	 * @param config The guild configuration.
	 * @returns Whether the member has a configured reviewer role.
	 */
	public static canReview(member: Member, config: GuildConfig): boolean {
		const reviewerRoles = config.data.ban_requests.reviewer_roles;
		return member.roles.some(roleId => reviewerRoles.includes(roleId));
	}

	/**
	 * Reviews a pending ban request and applies the selected action.
	 *
	 * @param data The review data and response context.
	 * @returns The rendered response shown to the reviewer.
	 */
	public static async reviewRequest(data: {
		requestId: number;
		action: BanRequestReviewAction;
		reviewer: Member;
		config: GuildConfig;
		reason: string | null;
		/** Skips the reviewer role check, for a manager clearing every open one. */
		skipReviewerCheck?: boolean;
	}): Promise<ResponseRenderResult> {
		const { requestId, action, reviewer, config, reason } = data;

		const reviewerVariables = createReviewerMemberVariables(reviewer);

		if (!data.skipReviewerCheck && !BanRequestManager.canReview(reviewer, config))
			return config.render("ban_request.review_permission_denied", {
				...reviewerVariables,
				ban_request_id: requestId
			});

		if (
			action === BanRequestReviewAction.Accept &&
			config.data.ban_requests.require_discord_permissions
		) {
			const reason = await findMissingDiscordPermission({
				config,
				member: reviewer,
				action: "Ban"
			});

			if (reason)
				return config.render("ban_request.missing_discord_permission", {
					...reviewerVariables,
					permission_reason: reason
				});
		}

		if (
			action === BanRequestReviewAction.Deny &&
			config.data.ban_requests.enforce_deny_reason &&
			!reason?.trim()
		)
			return config.render("ban_request.review_reason_required", {
				...reviewerVariables,
				ban_request_id: requestId
			});

		const request = await this._getRequest(requestId, reviewer.guildId);

		if (!request)
			return config.render("ban_request.not_found", {
				...reviewerVariables,
				ban_request_id: requestId
			});

		const [target, requester] = await Promise.all([
			client.fetchUser(request.target_id),
			client.fetchUser(request.requested_by)
		]);
		const targetVariables = createTargetUserVariables(target);

		if (request.status !== BanRequestStatus.Pending)
			return config.render("ban_request.already_resolved", {
				...reviewerVariables,
				...targetVariables,
				...createBanRequestVariables(request, request.status)
			});

		// Denying or disregarding lifts the timeout Repaint gave the target, which takes what lifting
		// one yourself does.
		if (
			action !== BanRequestReviewAction.Accept &&
			request.target_timed_out &&
			config.data.ban_requests.require_discord_permissions &&
			(await this._isTimedOut(reviewer.guildId, request.target_id))
		) {
			const reason = await findMissingDiscordPermission({
				config,
				member: reviewer,
				action: "Unmute"
			});

			if (reason)
				return config.render("ban_request.close_missing_discord_permission", {
					...reviewerVariables,
					permission_reason: reason
				});
		}

		let targetMember: Member | null = null;

		if (action === BanRequestReviewAction.Accept) {
			targetMember = await client
				.fetchGuildMember(reviewer.guildId, target.id)
				.catch(error => {
					if (isDiscordNotFoundError(error)) return null;

					throw error;
				});

			const clientMember = await client.fetchGuildMember(reviewer.guildId, client.user.id);
			const invalidHierarchy =
				targetMember !== null &&
				(!hasRoleHierarchy(reviewer, targetMember) ||
					!hasRoleHierarchy(clientMember, targetMember));

			if (
				invalidHierarchy ||
				!clientMember.permissions.has(PermissionFlagsBits.BanMembers)
			)
				return config.render("ban_request.accept_failed", {
					...reviewerVariables,
					...targetVariables,
					...createBanRequestVariables(request)
				});
		}

		const resolvedAt = new Date();
		const claimed = await database
			.updateTable("BanRequest")
			.set({
				status: ReviewStatuses[action],
				review_reason: reason?.trim() || null,
				resolved_by: reviewer.id,
				resolved_at: resolvedAt
			})
			.where("guild_id", "=", request.guild_id)
			.where("id", "=", request.id)
			.where("status", "=", BanRequestStatus.Pending)
			.returningAll()
			.executeTakeFirst();

		if (!claimed) {
			const resolved = await this._getRequest(request.id, reviewer.guildId);

			return config.render("ban_request.already_resolved", {
				...reviewerVariables,
				...targetVariables,
				...createBanRequestVariables(
					resolved ?? request,
					resolved?.status ?? request.status
				)
			});
		}

		let reviewed = claimed;
		let infractionVariables = null;

		if (action === BanRequestReviewAction.Accept) {
			const infraction = await InfractionManager.storeInfraction({
				action: InfractionAction.Ban,
				reason: claimed.reason,
				guild_id: claimed.guild_id,
				target_id: claimed.target_id,
				expires_at: claimed.expires_at,
				executor_id: reviewer.id
			});

			infractionVariables = createInfractionVariables(infraction);

			// Someone who already left gets no message about being banned from the server.
			if (config.data.ban_requests.notify_target && targetMember) {
				const notification = config.render("ban_request.target_notify", {
					...createRequesterUserVariables(requester),
					...reviewerVariables,
					...targetVariables,
					...createBanRequestVariables(claimed, ReviewLabels[action]),
					...infractionVariables
				});

				if (notification.status === "ready")
					await client.createDMMessage(target.id, notification.body).catch(error => {
						// Expected for someone who shares no server with Repaint, as one who left.
						if (!isNoMutualServerError(error))
							captureError(
								error,
								"Notify the target of an accepted ban request.",
								{
									guildId: config.id,
									targetId: target.id,
									responseKey: "ban_request.target_notify"
								}
							);

						return null;
					});
			}

			const deleteMessageSeconds = config.data.ban_requests.delete_message_seconds;
			const banOptions =
				deleteMessageSeconds === null
					? {}
					: { delete_message_seconds: deleteMessageSeconds };

			try {
				await client.banGuildMember(reviewer.guildId, target.id, banOptions, {
					reason: renderAuditLogReason(config, "audit_log.ban_request_ban", {
						...infractionVariables,
						...createBanRequestVariables(claimed, ReviewLabels[action]),
						...reviewerVariables,
						...createRequesterUserVariables(requester)
					})
				});
			} catch (error) {
				captureError(error, "Ban a user after accepting a ban request.", {
					guildId: config.id,
					targetId: target.id
				});
				await Promise.all([
					InfractionManager.deleteInfraction(infraction),
					this._releaseClaim(claimed, BanRequestStatus.Accepted)
				]);

				return config.render("ban_request.accept_failed", {
					...reviewerVariables,
					...targetVariables,
					...createBanRequestVariables(request)
				});
			}

			AuditLog.record(infractionEvent(infraction, byModerator(reviewer.id)));

			reviewed = await database
				.updateTable("BanRequest")
				.set({ infraction_id: infraction.id })
				.where("guild_id", "=", claimed.guild_id)
				.where("id", "=", claimed.id)
				.returningAll()
				.executeTakeFirstOrThrow();

			if (infraction.expires_at)
				await scheduleInfractionRemoval({
					guild_id: infraction.guild_id,
					target_id: infraction.target_id,
					expires_at: infraction.expires_at,
					infraction_id: infraction.id,
					infraction_action: InfractionAction.Ban
				});

			InfractionActions.runCustomActions({
				infraction,
				target: targetMember ?? target,
				executor: reviewer,
				config
			});

			void AutomaticInfractions.processInfractionThresholds({
				target: targetMember ?? target,
				infraction,
				config
			});
		} else if (claimed.target_timed_out) {
			await client
				.editGuildMember(claimed.guild_id, claimed.target_id, {
					communication_disabled_until: null
				})
				.catch(() => null);
		}

		AuditLog.record({
			guildId: reviewed.guild_id,
			action: REVIEW_AUDIT_ACTIONS[action],
			actor: byModerator(reviewer.id),
			targetId: reviewed.target_id,
			reference: { type: "ban_request", id: reviewed.id },
			// A denial's reason is the reviewer's own words.
			reason: action === BanRequestReviewAction.Deny ? reason : null
		});

		const variables = {
			...createRequesterUserVariables(requester),
			...reviewerVariables,
			...targetVariables,
			...createBanRequestVariables(reviewed, ReviewLabels[action])
		};

		const updates: Promise<unknown>[] = [
			this._updateReviewMessage(config, reviewed, action, variables),
			sendLog({
				config,
				category: "ban_requests",
				key: "logging.ban_request_reviewed",
				variables
			})
		];

		if (
			action !== BanRequestReviewAction.Disregard &&
			config.data.ban_requests.notify_requester
		)
			updates.push(this._notifyRequester(config, variables));

		await Promise.all(updates);

		const responseKey = ReviewResponseKeys[action];

		return action === BanRequestReviewAction.Accept
			? config.render(responseKey, { ...variables, ...infractionVariables! })
			: config.render(responseKey, variables);
	}

	/**
	 * Resolves pending requests when their target is banned outside the request workflow.
	 *
	 * @param guildId The guild in which the ban occurred.
	 * @param target The banned user.
	 * @param config The guild configuration.
	 */
	public static async resolveExternalBan(
		guildId: Snowflake,
		target: User,
		config: GuildConfig
	): Promise<void> {
		const requests = await database
			.updateTable("BanRequest")
			.set({
				status: BanRequestStatus.Resolved,
				review_reason: "Resolved automatically from a user ban.",
				resolved_by: client.user.id,
				resolved_at: new Date()
			})
			.where("guild_id", "=", guildId)
			.where("target_id", "=", target.id)
			.where("status", "=", BanRequestStatus.Pending)
			.returningAll()
			.execute();

		for (const request of requests)
			AuditLog.record({
				guildId,
				action: "ban_request_closed",
				actor: BY_REPAINT,
				targetId: request.target_id,
				reference: { type: "ban_request", id: request.id },
				note: "Its member was banned elsewhere"
			});

		for (const request of requests) {
			const requester = await client.fetchUser(request.requested_by).catch(() => null);
			if (!requester) continue;

			const variables = {
				...createRequesterUserVariables(requester),
				...createTargetUserVariables(target),
				...createBanRequestVariables(request, "Resolved")
			};

			await sendLog({
				config,
				category: "ban_requests",
				key: "logging.ban_request_reviewed",
				variables: { ...variables, ...createReviewerMemberVariables(client.user) }
			});

			const response = config.render("ban_request.auto_resolved", variables);
			const webhook = parseDiscordWebhookURL(config.data.ban_requests.webhook?.url);
			const reviewMessageId = request.review_message_id;

			if (!webhook || !reviewMessageId) continue;

			if (config.data.ban_requests.delete_submission_on_review) {
				await this._deleteReviewMessage(config, webhook, reviewMessageId);
				continue;
			}

			if (response.status !== "ready") continue;

			await editReviewMessage({
				guildId,
				responseKey: "ban_request.auto_resolved",
				operation: "Resolve a ban request's review message after a ban.",
				body: response.body,
				renderDefault: () =>
					config.renderDefault("ban_request.auto_resolved", variables),
				edit: body =>
					client.editWebhookMessage(webhook.id, webhook.token, reviewMessageId, body)
			}).catch(() => null);
		}
	}

	/**
	 * Fetches a request scoped to one guild.
	 *
	 * @param requestId The request ID.
	 * @param guildId The guild that owns the request.
	 * @returns The request, or undefined when it does not exist.
	 */
	private static async _getRequest(
		requestId: number,
		guildId: Snowflake
	): Promise<BanRequest | undefined> {
		return database
			.selectFrom("BanRequest")
			.selectAll()
			.where("id", "=", requestId)
			.where("guild_id", "=", guildId)
			.executeTakeFirst();
	}

	/**
	 * Deletes a request only while it is still pending.
	 *
	 * @param request The request.
	 */
	private static async _deletePendingRequest(
		request: Pick<BanRequest, "guild_id" | "id">
	): Promise<void> {
		await database
			.deleteFrom("BanRequest")
			.where("guild_id", "=", request.guild_id)
			.where("id", "=", request.id)
			.where("status", "=", BanRequestStatus.Pending)
			.executeTakeFirst();
	}

	/**
	 * Checks whether a member is timed out now, asking Discord so a timeout that ended or was lifted
	 * by hand isn't missed.
	 *
	 * @param guildId The server's ID.
	 * @param userId The member's ID.
	 * @returns Whether they're in the server with a timeout still running.
	 */
	private static async _isTimedOut(guildId: Snowflake, userId: Snowflake): Promise<boolean> {
		const member = await client
			.fetchGuildMember(guildId, userId, { force: true })
			.catch(error => {
				if (isDiscordNotFoundError(error)) return null;

				throw error;
			});

		return (member?.communicationDisabledUntil?.getTime() ?? 0) > Date.now();
	}

	/**
	 * Releases a review claim after its Discord action fails.
	 *
	 * @param request The request.
	 * @param status The claimed status to release.
	 */
	private static async _releaseClaim(
		request: Pick<BanRequest, "guild_id" | "id">,
		status: BanRequest["status"]
	): Promise<void> {
		await database
			.updateTable("BanRequest")
			.set({
				status: BanRequestStatus.Pending,
				review_reason: null,
				resolved_by: null,
				resolved_at: null
			})
			.where("guild_id", "=", request.guild_id)
			.where("id", "=", request.id)
			.where("status", "=", status)
			.executeTakeFirst();
	}

	/**
	 * Deletes a reviewed request's message, for servers that keep the review channel clear.
	 *
	 * @param config The guild configuration.
	 * @param webhook The review webhook.
	 * @param messageId The review message.
	 */
	private static async _deleteReviewMessage(
		config: GuildConfig,
		webhook: { id: Snowflake; token: string },
		messageId: Snowflake
	): Promise<void> {
		await client.deleteWebhookMessage(webhook.id, webhook.token, messageId).catch(error => {
			captureError(error, "Delete a reviewed ban request's message.", {
				guildId: config.id,
				channelId: config.data.ban_requests.webhook?.channel_id
			});
			return null;
		});
	}

	/**
	 * Updates the original webhook message with its final review state.
	 *
	 * @param config The guild configuration.
	 * @param request The reviewed request.
	 * @param action The action taken on the request.
	 * @param variables The variables shared by reviewed responses.
	 * @returns The updated message, or null if it could not be updated.
	 */
	private static async _updateReviewMessage(
		config: GuildConfig,
		request: BanRequest,
		action: BanRequestReviewAction,
		variables: BanRequestReviewVariables
	): Promise<Message | null> {
		const webhook = parseDiscordWebhookURL(config.data.ban_requests.webhook?.url);
		if (!webhook || !request.review_message_id) return null;

		const reviewMessageId = request.review_message_id;

		if (config.data.ban_requests.delete_submission_on_review) {
			await this._deleteReviewMessage(config, webhook, reviewMessageId);
			return null;
		}

		const responseKey = ReviewMessageResponseKeys[action];
		const response = config.render(responseKey, variables);
		if (response.status !== "ready") return null;

		return editReviewMessage({
			guildId: config.id,
			responseKey,
			operation: "Update a ban request's review message.",
			body: response.body,
			renderDefault: () => config.renderDefault(responseKey, variables),
			edit: body =>
				client.editWebhookMessage(webhook.id, webhook.token, reviewMessageId, body)
		}).catch(error => {
			captureError(error, "Deliver a ban-request review response.", {
				guildId: config.id,
				channelId: config.data.ban_requests.webhook?.channel_id
			});
			return null;
		});
	}

	/**
	 * Tells the requester how their request went, where the server logs that or else through the
	 * review webhook.
	 *
	 * @param config The guild configuration.
	 * @param variables The variables shared by reviewed responses.
	 */
	private static async _notifyRequester(
		config: GuildConfig,
		variables: BanRequestReviewVariables
	): Promise<void> {
		if (config.data.logging.ban_request_results.webhooks.length) {
			await sendLog({
				config,
				category: "ban_request_results",
				key: "ban_request.requester_notify",
				variables
			});
			return;
		}

		const webhook = parseDiscordWebhookURL(config.data.ban_requests.webhook?.url);
		if (!webhook) return;

		const response = config.render("ban_request.requester_notify", variables);
		if (response.status !== "ready") return;

		await client
			.executeWebhook(webhook.id, webhook.token, { ...response.body, wait: true })
			.catch(error => {
				captureError(error, "Deliver a ban-request review response.", {
					guildId: config.id,
					channelId: config.data.ban_requests.webhook?.channel_id
				});
			});
	}
}
