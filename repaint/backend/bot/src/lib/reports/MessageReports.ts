import { Snowflake, MessageType, PermissionFlagsBits } from "@discordjs/core";
import {
	InfractionAction,
	MessageReport,
	NewMessageReport,
	MessageDeletionSource,
	MessageReportAutoReason,
	MessageReportStatus,
	nextId
} from "@repaint/database";
import {
	ResponseRenderResult,
	createExecutorMemberVariables,
	createMessageReportVariables,
	createRequesterUserVariables,
	createReviewerMemberVariables,
	createTargetUserVariables
} from "@repaint/responses";
import { findReportBlock } from "@repaint/config";
import { EmptyMessageContent, parseDuration } from "@repaint/utils";
import { sql } from "kysely";
import { GuildChannel, GuildMessage, Member, Message, User } from "@repaint/discord-core";
import { AuditActor, BY_REPAINT, byModerator, AuditLog } from "@lib/AuditLog.js";
import {
	isDiscordNotFoundError,
	isHiddenChannel,
	captureError,
	getMessageText,
	getReplyReferenceId,
	cleanMessageContent
} from "@lib/Utils.js";
import { DelegatedAction, findMissingDiscordPermission } from "@lib/Permissions.js";
import { MessageDeletions, DeletionAttribution } from "@lib/MessageDeletions.js";
import {
	MessageReportReviewAction,
	ReportDeletionRuleKeys,
	ReportRuleOutcomes,
	ReviewLabels,
	ReviewMessageResponseKeys,
	ReviewResponseKeys,
	ReviewStatuses,
	MessageReportActionContextData,
	MessageReportActionContextResult,
	MessageReportDeletionTarget,
	ReportPunishment,
	updatePendingReportReviewMessage,
	publishReportReviewMessage,
	finishReportReviewMessage,
	getPendingReport,
	deletePendingReport,
	getReport,
	ReportState
} from "@lib/reports/Reports.js";
import { client, database } from "@root/Runtime.js";
import {
	PunishmentResult,
	ban,
	kick,
	mute,
	warn,
	PUNISHMENT_PERMISSIONS
} from "@lib/infractions/Punishments.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { MessageManager } from "@lib/Messages.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { DetectionManager } from "@lib/detection/managers/DetectionManager.js";

export class MessageReportManager {
	/**
	 * Checks whether message reports are turned on and have a channel to go to. Anything to do
	 * with reports checks this first.
	 *
	 * @param config The guild configuration.
	 * @returns Whether message reports can be used.
	 */
	public static isConfigured(config: GuildConfig): boolean {
		return (
			config.data.message_reports.enabled && Boolean(config.data.message_reports.webhook)
		);
	}

	/**
	 * Validates a report before opening a modal or attempting persistence.
	 *
	 * @param data The reporter, target message, and guild configuration.
	 * @returns A rendered rejection response, or null when submission may continue.
	 */
	public static async validateSubmission(data: {
		reporter: Member;
		message: Message;
		config: GuildConfig;
		checkExisting?: boolean;
	}): Promise<ResponseRenderResult | null> {
		const { reporter, message, config } = data;
		const requesterVariables = createRequesterUserVariables(reporter.user);

		if (!MessageReportManager.isConfigured(config))
			return config.render("message_report.not_configured", requesterVariables);

		if (message.guildId !== reporter.guildId)
			return config.render("message_report.invalid_message", requesterVariables);

		const targetVariables = createTargetUserVariables(message.author);
		const userVariables = { ...requesterVariables, ...targetVariables };

		if (message.author.id === reporter.id)
			return config.render("message_report.self", userVariables);

		const block = findReportBlock(
			config.data.message_reports.blacklisted_users,
			reporter.id,
			Date.now()
		);

		if (block)
			return config.render("message_report.reporter_blacklisted", {
				...requesterVariables,
				message_report_block_until: block.until
			});

		if (
			message.author.bot ||
			message.webhookId !== null ||
			(message.type !== MessageType.Default && message.type !== MessageType.Reply)
		)
			return config.render("message_report.automated_message", userVariables);

		let targetMember = message.member;

		if (
			!targetMember &&
			(config.data.message_reports.enforce_member_in_guild ||
				config.data.message_reports.immune_roles.length > 0)
		) {
			targetMember = await client
				.fetchGuildMember(reporter.guildId, message.author.id)
				.catch(error => {
					if (isDiscordNotFoundError(error)) return null;

					throw error;
				});
		}

		if (config.data.message_reports.enforce_member_in_guild && !targetMember)
			return config.render("message_report.member_required", userVariables);

		if (
			targetMember?.roles.some(roleId =>
				config.data.message_reports.immune_roles.includes(roleId)
			)
		)
			return config.render("message_report.immune", userVariables);

		if (data.checkExisting === false) return null;

		const existing = await getPendingReport(reporter.guildId, message.id);

		if (
			existing &&
			(existing.reported_by === reporter.id ||
				existing.additional_reporters.includes(reporter.id))
		)
			return config.render("message_report.already_reported", {
				...userVariables,
				...createMessageReportVariables(existing)
			});

		return null;
	}

	/**
	 * Creates a new report or adds a reporter to the existing pending report.
	 *
	 * @param data The report submission and response context.
	 * @returns The rendered response shown to the reporter.
	 */
	public static async submitReport(data: {
		reporter: Member;
		message: Message;
		reason: string | null;
		config: GuildConfig;
	}): Promise<ResponseRenderResult> {
		const { reporter, message, config } = data;
		const blocked = await this.validateSubmission({
			reporter,
			message,
			config,
			checkExisting: false
		});
		if (blocked) return blocked;
		if (!message.inGuild())
			throw new Error("A direct-message payload passed report validation.");

		const requesterVariables = createRequesterUserVariables(reporter.user);
		const targetVariables = createTargetUserVariables(message.author);
		const userVariables = { ...requesterVariables, ...targetVariables };
		const reason = data.reason?.trim() || config.data.message_reports.default_reason;

		if (config.data.message_reports.enforce_report_reason && !reason)
			return config.render("message_report.reason_required", userVariables);

		if (reason && reason.length > 1_024)
			return config.render("message_report.reason_too_long", userVariables);

		const serialized = MessageManager.serialize(message);
		// A forward isn't a reply: what it copies is part of the reported message itself.
		const referenceId = getReplyReferenceId(message);
		const reference = !referenceId
			? null
			: message.referencedMessage?.inGuild()
				? MessageManager.serialize(message.referencedMessage)
				: await MessageManager.get(reporter.guildId, referenceId);

		const storedReferenceId = reference?.id ?? referenceId;
		const referenceChannelId = referenceId
			? (reference?.channel_id ?? message.messageReference?.channelId ?? null)
			: null;
		const autoDisregardAt = this._getAutoDisregardAt(config);

		const result = await database.transaction().execute(async transaction => {
			const lockKey = `${reporter.guildId}:${message.id}`;

			await sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(
				transaction
			);

			const existing = await transaction
				.selectFrom("MessageReport")
				.selectAll()
				.where("guild_id", "=", reporter.guildId)
				.where("message_id", "=", message.id)
				.where("status", "=", MessageReportStatus.Pending)
				.executeTakeFirst();

			if (existing) {
				if (
					existing.reported_by === reporter.id ||
					existing.additional_reporters.includes(reporter.id)
				)
					return { status: "existing" as const, report: existing };

				const updated = await transaction
					.updateTable("MessageReport")
					.set({
						additional_reporters: [...existing.additional_reporters, reporter.id]
					})
					.where("guild_id", "=", existing.guild_id)
					.where("id", "=", existing.id)
					.where("status", "=", MessageReportStatus.Pending)
					.returningAll()
					.executeTakeFirstOrThrow();

				return { status: "aggregated" as const, report: updated };
			}

			// One guild-wide lock keeps two new reports from both passing the open report limit.
			await sql`select pg_advisory_xact_lock(hashtextextended(${`reports:${reporter.guildId}`}, 0))`.execute(
				transaction
			);

			const open = await transaction
				.selectFrom("MessageReport")
				.select(eb => eb.fn.countAll<string>().as("count"))
				.where("guild_id", "=", reporter.guildId)
				.where("status", "=", MessageReportStatus.Pending)
				.executeTakeFirstOrThrow();

			if (Number(open.count) >= config.limit("open_message_reports"))
				return { status: "limit" as const };

			const values: NewMessageReport = {
				id: await nextId(transaction, reporter.guildId, "MessageReport"),
				guild_id: reporter.guildId,
				message_id: serialized.id,
				channel_id: serialized.channel_id,
				author_id: serialized.author_id,
				message_url: `https://discord.com/channels/${reporter.guildId}/${message.channelId}/${message.id}`,
				message_content: cleanMessageContent(
					serialized.content || EmptyMessageContent,
					client,
					reporter.guildId
				),
				attachment_urls: serialized.attachment_urls,
				message_created_at: serialized.created_at,
				reference_id: storedReferenceId,
				reference_channel_id: referenceChannelId,
				reference_author_id: reference?.author_id ?? null,
				reference_url:
					storedReferenceId && referenceChannelId
						? `https://discord.com/channels/${reporter.guildId}/${referenceChannelId}/${storedReferenceId}`
						: null,
				reference_content: reference
					? cleanMessageContent(
							reference.content || EmptyMessageContent,
							client,
							reporter.guildId
						)
					: null,
				reference_attachment_urls: reference?.attachment_urls ?? [],
				reference_created_at: reference?.created_at ?? null,
				reported_by: reporter.id,
				report_reason: reason,
				auto_disregard_at: autoDisregardAt
			};

			const created = await transaction
				.insertInto("MessageReport")
				.values(values)
				.returningAll()
				.executeTakeFirstOrThrow();

			return { status: "created" as const, report: created };
		});

		if (result.status === "limit")
			return config.render("message_report.limit_reached", {
				...userVariables,
				open_limit: config.limit("open_message_reports")
			});

		if (result.status === "existing")
			return config.render("message_report.already_reported", {
				...userVariables,
				...createMessageReportVariables(result.report)
			});

		if (result.status === "aggregated") {
			await updatePendingReportReviewMessage(config, result.report, message.author);

			return config.render("message_report.submitted", {
				...userVariables,
				...createMessageReportVariables(result.report)
			});
		}

		const published = await publishReportReviewMessage(config, result.report, message.author);

		if (!published) {
			await deletePendingReport(result.report);

			return config.render("message_report.submission_failed", {
				...userVariables,
				message_report_id: result.report.id
			});
		}

		// Sent once for a report, however many join it. The report doesn't wait for it.
		void DetectionManager.reportFiled(config.id, {
			id: published.id,
			messageId: published.message_id,
			channelId: published.channel_id,
			authorId: published.author_id
		}).catch((error: unknown) =>
			captureError(error, "Could not send a report as a signal.", {
				guildId: config.id,
				reportId: published.id
			})
		);

		return config.render("message_report.submitted", {
			...userVariables,
			...createMessageReportVariables(published)
		});
	}

	/**
	 * Reviews a pending message report.
	 *
	 * @param data The review action and response context.
	 * @returns The rendered response shown to the reviewer.
	 */
	public static async reviewReport(data: {
		reportId: number;
		action: MessageReportReviewAction;
		reviewer: Member;
		config: GuildConfig;
		/** Skips the reviewer role check, for a manager clearing every open one. */
		skipReviewerCheck?: boolean;
	}): Promise<ResponseRenderResult> {
		const { reportId, action, reviewer, config } = data;
		const reviewerVariables = createReviewerMemberVariables(reviewer);

		if (!data.skipReviewerCheck && !this.canReview(reviewer, config))
			return config.render("message_report.review_permission_denied", {
				...reviewerVariables,
				message_report_id: reportId
			});

		const report = await getReport(reportId, reviewer.guildId);

		if (!report)
			return config.render("message_report.not_found", {
				...reviewerVariables,
				message_report_id: reportId
			});

		const target = await client.fetchUser(report.author_id);
		const targetVariables = createTargetUserVariables(target);

		if (report.status !== MessageReportStatus.Pending)
			return config.render("message_report.already_resolved", {
				...reviewerVariables,
				...targetVariables,
				...createMessageReportVariables(report)
			});

		const claimed = await database
			.updateTable("MessageReport")
			.set({
				status: ReviewStatuses[action],
				resolved_by: reviewer.id,
				resolved_at: new Date()
			})
			.where("guild_id", "=", report.guild_id)
			.where("id", "=", report.id)
			.where("status", "=", MessageReportStatus.Pending)
			.returningAll()
			.executeTakeFirst();

		if (!claimed) {
			const resolved = await getReport(report.id, reviewer.guildId);

			return config.render("message_report.already_resolved", {
				...reviewerVariables,
				...targetVariables,
				...createMessageReportVariables(resolved ?? report)
			});
		}

		this._recordClosing(claimed, byModerator(reviewer.id));

		// A report a moderator disregards stops counting toward any case. One Repaint closes itself,
		// such as when its author deletes the message, still counts: nobody judged it false.
		if (claimed.status === MessageReportStatus.Disregarded)
			void DetectionManager.reportDisregarded(claimed.guild_id, claimed.id).catch(
				(error: unknown) =>
					captureError(error, "Could not withdraw a disregarded report's signal.", {
						guildId: claimed.guild_id,
						reportId: claimed.id
					})
			);

		const reviewed =
			action === MessageReportReviewAction.Resolve
				? await this._deleteOnResolve(config, claimed, reviewer)
				: claimed;

		const variables = {
			...reviewerVariables,
			...targetVariables,
			...createMessageReportVariables(reviewed, ReviewLabels[action])
		};

		await finishReportReviewMessage(
			config,
			claimed,
			ReviewMessageResponseKeys[action],
			variables
		);

		return config.render(ReviewResponseKeys[action], variables);
	}

	/**
	 * Gets a pending report for an interactive moderator action.
	 *
	 * @param data The report, reviewer, and guild configuration.
	 * @returns The action context, or the rendered reason the action cannot continue.
	 */
	public static async getActionContext(
		data: MessageReportActionContextData
	): Promise<MessageReportActionContextResult> {
		const { reportId, reviewer, config } = data;
		const reviewerVariables = createReviewerMemberVariables(reviewer);

		if (!this.canReview(reviewer, config))
			return {
				ok: false,
				response: config.render("message_report.review_permission_denied", {
					...reviewerVariables,
					message_report_id: reportId
				})
			};

		const report = await getReport(reportId, reviewer.guildId);

		if (!report)
			return {
				ok: false,
				response: config.render("message_report.not_found", {
					...reviewerVariables,
					message_report_id: reportId
				})
			};

		const target = await client.fetchUser(report.author_id);

		if (report.status !== MessageReportStatus.Pending)
			return {
				ok: false,
				response: config.render("message_report.already_resolved", {
					...reviewerVariables,
					...createTargetUserVariables(target),
					...createMessageReportVariables(report)
				})
			};

		return { ok: true, context: { report, target } };
	}

	/**
	 * Deletes the original or referenced message attached to a pending report.
	 *
	 * @param data The deletion target and review context.
	 * @returns The rendered response shown to the reviewer.
	 */
	public static async deleteReportedMessage(data: {
		reportId: number;
		target: MessageReportDeletionTarget;
		reviewer: Member;
		config: GuildConfig;
	}): Promise<ResponseRenderResult> {
		const { reportId, target, reviewer, config } = data;
		const reviewerVariables = createReviewerMemberVariables(reviewer);

		if (!this.canReview(reviewer, config))
			return config.render("message_report.review_permission_denied", {
				...reviewerVariables,
				message_report_id: reportId
			});

		const report = await getReport(reportId, reviewer.guildId);

		if (!report)
			return config.render("message_report.not_found", {
				...reviewerVariables,
				message_report_id: reportId
			});

		if (report.status !== MessageReportStatus.Pending) {
			const targetUser = await client.fetchUser(report.author_id);

			return config.render("message_report.already_resolved", {
				...reviewerVariables,
				...createTargetUserVariables(targetUser),
				...createMessageReportVariables(report)
			});
		}

		const channelId = target === "original" ? report.channel_id : report.reference_channel_id;
		const messageId = target === "original" ? report.message_id : report.reference_id;

		if (!channelId || !messageId)
			return config.render("message_report.delete_failed", {
				...reviewerVariables,
				message_report_deleted_channel_id: channelId ?? report.channel_id,
				message_report_deleted_message_id: messageId ?? report.message_id,
				message_report_deleted_message_kind: target
			});

		const variables = {
			...reviewerVariables,
			message_report_deleted_channel_id: channelId,
			message_report_deleted_message_id: messageId,
			message_report_deleted_message_kind: target
		};

		// A deletion seen through the gateway owns the report's deleter; never overwrite it.
		if (target === "original" ? report.message_deleted : report.reference_deleted)
			return config.render("message_report.already_deleted", variables);
		const channel = await client.fetchChannel(channelId).catch(() => null);
		const clientMember = await client
			.fetchGuildMember(reviewer.guildId, client.user.id)
			.catch(() => null);
		const clientPermissions =
			channel?.isGuildBased() && clientMember
				? channel.permissionsFor(clientMember)
				: null;

		// Repaint can't delete where it can't see, whatever the placeholder overwrites say.
		const isHidden = channel?.isGuildBased() ? isHiddenChannel(channel) : false;
		if (isHidden || !clientPermissions?.has(PermissionFlagsBits.ManageMessages))
			return config.render("message_report.bot_delete_permission_denied", variables);

		const refusal = await this.checkDiscordPermission({
			config,
			reviewer,
			action: "Delete",
			channel: channel?.isGuildBased() ? channel : null
		});
		if (refusal) return refusal;

		try {
			await MessageDeletions.deleteAnnounced(messageId, reviewer.id, () =>
				client.deleteChannelMessage(channelId, messageId)
			);
		} catch (error) {
			// Already gone: the gateway deletion event records who deleted it.
			if (isDiscordNotFoundError(error))
				return config.render("message_report.already_deleted", variables);

			return config.render("message_report.delete_failed", variables);
		}

		const updated = await database
			.updateTable("MessageReport")
			.set(
				target === "original"
					? {
							message_deleted: true,
							message_deleted_by: reviewer.id,
							message_deleted_source: MessageDeletionSource.Reviewer
						}
					: {
							reference_deleted: true,
							reference_deleted_by: reviewer.id,
							reference_deleted_source: MessageDeletionSource.Reviewer
						}
			)
			.where("guild_id", "=", report.guild_id)
			.where("id", "=", report.id)
			.where(target === "original" ? "message_deleted" : "reference_deleted", "=", false)
			.returningAll()
			.executeTakeFirst();

		if (!updated) return config.render("message_report.already_deleted", variables);

		AuditLog.record({
			guildId: report.guild_id,
			action: "message_deleted",
			actor: byModerator(reviewer.id),
			targetId: target === "original" ? report.author_id : report.reference_author_id,
			channelId,
			reference: { type: "report", id: report.id },
			count: 1
		});

		if (updated.status === MessageReportStatus.Pending) {
			// Rules answer the reported message, not one it replies to.
			const closed =
				target === "original"
					? await this.applyDeletionRules(
							config,
							[updated],
							MessageDeletionSource.Reviewer
						)
					: new Set<number>();

			if (!closed.has(updated.id)) {
				const author = await client.fetchUser(updated.author_id);
				await updatePendingReportReviewMessage(config, updated, author);
			}
		}

		return config.render("message_report.deleted", variables);
	}

	/**
	 * Punishes a report's author as its reviewer, from the report's message or the dashboard,
	 * through the same checks as the punishment's command. From the report's message the reviewer
	 * needs to be able to use the command; from the dashboard, where no command runs, they need its
	 * Discord permission. The report stays waiting either way.
	 *
	 * @param data The report, the punishment, who gives it, and where from.
	 * @returns The punishment's own response, or why it wasn't given.
	 */
	public static async punishReportedMember(data: {
		reportId: number;
		action: ReportPunishment;
		reviewer: Member;
		reason: string | null;
		expiration: string | null;
		config: GuildConfig;
		surface: "discord" | "dashboard";
	}): Promise<ResponseRenderResult> {
		const { reportId, action, reviewer, reason, config, surface } = data;
		const commandName = action.toLowerCase();
		const executorVariables = createExecutorMemberVariables(reviewer);
		const permission = PUNISHMENT_PERMISSIONS[InfractionAction[action]];

		if (!config.isCommandEnabled(commandName))
			return config.render("command.disabled", {
				...executorVariables,
				command_name: commandName
			});

		const isAllowed =
			surface === "dashboard"
				? permission !== undefined && reviewer.permissions.has(permission.flag)
				: await config.canExecuteApplicationCommand(reviewer, commandName);

		if (!isAllowed)
			return config.render("command.permission_denied", {
				...executorVariables,
				command_name: commandName
			});

		const refusal = await this.checkDiscordPermission({ config, reviewer, action });
		if (refusal) return refusal;

		const result = await this.getActionContext({ reviewer, reportId, config });
		if (!result.ok) return result.response;

		const { report, target } = result.context;
		const targetMember = await client
			.fetchGuildMember(reviewer.guildId, target.id)
			.catch(() => null);

		// A ban works on someone who left; the other punishments need them in the server.
		if (!targetMember && action !== InfractionAction.Ban)
			return config.render("message_report.action_target_unavailable", {
				...createReviewerMemberVariables(reviewer),
				...createTargetUserVariables(target),
				...createMessageReportVariables(report)
			});

		const expiration = action === InfractionAction.Kick ? null : data.expiration;
		const options = { executor: reviewer, reason, config };
		const releasePreservedReport =
			action === InfractionAction.Ban
				? ReportState.preserveReportForNextBan(reviewer.guildId, target.id, report.id)
				: null;
		let punished: PunishmentResult;

		try {
			if (action === InfractionAction.Ban)
				punished = await ban({
					...options,
					expiration,
					target: targetMember ?? target
				});
			else if (!targetMember)
				throw new Error(`A report ${commandName} needs the target in the server.`);
			else if (action === InfractionAction.Mute)
				punished = await mute({ ...options, expiration, target: targetMember });
			else if (action === InfractionAction.Warn)
				punished = await warn({ ...options, expiration, target: targetMember });
			else punished = await kick({ ...options, target: targetMember });
		} catch (error) {
			releasePreservedReport?.();
			throw error;
		}

		if (!punished.infraction) releasePreservedReport?.();

		return punished.response;
	}

	/**
	 * Records the latest edit of a message with a pending report, and shows it on the review
	 * message beside what was reported.
	 *
	 * @param message The edited message.
	 * @param config The message guild's configuration.
	 * @returns A promise that resolves after every matching review message has been updated.
	 */
	public static async recordEdit(message: GuildMessage, config: GuildConfig): Promise<void> {
		const { editedAt } = message;

		// Without an edit time, Discord only added or removed something of its own.
		if (!editedAt || !config.data.message_reports.enabled) return;

		const content = cleanMessageContent(
			getMessageText(message) || EmptyMessageContent,
			client,
			message.guildId
		);

		const reports = await database
			.updateTable("MessageReport")
			.set({ message_edited_content: content, message_edited_at: editedAt })
			.where("guild_id", "=", message.guildId)
			.where("message_id", "=", message.id)
			.where("status", "=", MessageReportStatus.Pending)
			// Updates can arrive out of order, and repeat.
			.where(expression =>
				expression.or([
					expression("message_edited_at", "is", null),
					expression("message_edited_at", "<", editedAt)
				])
			)
			.returningAll()
			.execute();

		for (const report of reports)
			await updatePendingReportReviewMessage(config, report, message.author);
	}

	/**
	 * Marks pending reports whose original or referenced message was deleted outside the
	 * report's Delete button, then refreshes their review messages.
	 *
	 * @param data The deleted messages, and whether Discord deleted them in bulk.
	 * @returns A promise that resolves after every matching report has been updated.
	 */
	public static async markExternallyDeleted(data: {
		guildId: Snowflake;
		channelId: Snowflake;
		messageIds: readonly Snowflake[];
		isBulk: boolean;
		deletedAt: number;
	}): Promise<void> {
		const { guildId, channelId, messageIds, isBulk, deletedAt } = data;
		if (!messageIds.length) return;

		const config = await ConfigManager.getGuildConfig(guildId);
		if (!this.isConfigured(config)) return;

		const reports = await database
			.selectFrom("MessageReport")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("status", "=", MessageReportStatus.Pending)
			.where(eb =>
				eb.or([
					eb.and([
						eb("message_id", "in", messageIds),
						eb("channel_id", "=", channelId),
						eb("message_deleted", "=", false)
					]),
					eb.and([
						eb("reference_id", "in", messageIds),
						eb("reference_channel_id", "=", channelId),
						eb("reference_deleted", "=", false)
					])
				])
			)
			.execute();

		if (!reports.length) return;

		const deleted = new Set(messageIds);
		const updates = reports.flatMap(report => {
			const targets: MessageReportDeletionTarget[] = [];

			if (deleted.has(report.message_id) && !report.message_deleted)
				targets.push("original");
			if (
				report.reference_id &&
				deleted.has(report.reference_id) &&
				!report.reference_deleted
			)
				targets.push("reference");

			return targets.map(target => ({ report, target }));
		});

		// Each deletion is attributed once and shared: attributing it again for another report
		// would find its audit-log entry already claimed and wrongly blame the author.
		const attributions = new Map<Snowflake, Promise<DeletionAttribution>>();
		const attributeOnce = (messageId: Snowflake, authorId: Snowflake | null) => {
			let attribution = attributions.get(messageId);

			if (!attribution) {
				attribution = MessageDeletions.attribute({
					guildId,
					channelId,
					messageId,
					authorId,
					deletedAt,
					isBulk
				});
				attributions.set(messageId, attribution);
			}

			return attribution;
		};

		await Promise.all(
			updates.map(async ({ report, target }) => {
				const { source, actorId } =
					target === "original"
						? await attributeOnce(report.message_id, report.author_id)
						: await attributeOnce(
								report.reference_id!,
								report.reference_author_id
							);

				const updated = await database
					.updateTable("MessageReport")
					.set(
						target === "original"
							? {
									message_deleted: true,
									message_deleted_by: actorId,
									message_deleted_source: source
								}
							: {
									reference_deleted: true,
									reference_deleted_by: actorId,
									reference_deleted_source: source
								}
					)
					.where("guild_id", "=", report.guild_id)
					.where("id", "=", report.id)
					.where("status", "=", MessageReportStatus.Pending)
					.where(
						target === "original" ? "message_deleted" : "reference_deleted",
						"=",
						false
					)
					.returningAll()
					.executeTakeFirst();

				// The Delete button, a review, or another delivery got there first.
				if (!updated) return;

				// Rules answer the reported message, not one it replies to.
				if (target === "original") {
					const closed = await this.applyDeletionRules(config, [updated], source);
					if (closed.has(updated.id)) return;
				}

				const author = await client.fetchUser(updated.author_id);
				await updatePendingReportReviewMessage(config, updated, author);
			})
		);
	}

	/**
	 * Applies the server's rules for deleted messages to waiting reports of a message that was
	 * just deleted. Each report is claimed as a review claims it, so a rule and a moderator can't
	 * both close it.
	 *
	 * @param config The guild configuration holding the rules.
	 * @param reports Waiting reports whose reported message it was.
	 * @param source Who deleted it.
	 * @returns The IDs of the reports a rule closed.
	 */
	public static async applyDeletionRules(
		config: GuildConfig,
		reports: readonly MessageReport[],
		source: MessageDeletionSource
	): Promise<ReadonlySet<number>> {
		const closed = new Set<number>();
		const settings = config.data.message_reports;
		const ruleKey = ReportDeletionRuleKeys[source];
		const rule = ruleKey ? settings.automation.on_message_deleted[ruleKey] : "none";

		if (!settings.enabled || rule === "none" || !reports.length) return closed;

		const outcome = ReportRuleOutcomes[rule];

		for (const report of reports) {
			const claimed = await database
				.updateTable("MessageReport")
				.set({
					status: outcome.status,
					resolved_by: client.user.id,
					resolved_at: new Date(),
					auto_reason: MessageReportAutoReason.MessageDeleted
				})
				.where("guild_id", "=", config.id)
				.where("id", "=", report.id)
				.where("status", "=", MessageReportStatus.Pending)
				.returningAll()
				.executeTakeFirst();

			if (!claimed) continue;

			closed.add(claimed.id);
			this._recordClosing(claimed, BY_REPAINT, "Its message was deleted");

			// The report is closed whatever happens next, and whoever deleted the message
			// shouldn't hear of a failure to redraw it.
			try {
				await this._finishAutomaticReview(config, claimed, outcome);
			} catch (error) {
				captureError(error, "Redraw a report a deleted-message rule closed.", {
					guildId: config.id,
					reportId: claimed.id
				});
			}
		}

		return closed;
	}

	/**
	 * Redraws a report's review message after Repaint closed it by itself.
	 *
	 * @param config The guild configuration.
	 * @param report The closed report.
	 * @param outcome How it was closed.
	 */
	private static async _finishAutomaticReview(
		config: GuildConfig,
		report: MessageReport,
		outcome: (typeof ReportRuleOutcomes)[keyof typeof ReportRuleOutcomes]
	): Promise<void> {
		const [target, reviewer] = await Promise.all([
			client.fetchUser(report.author_id),
			client.fetchGuildMember(config.id, client.user.id)
		]);

		await finishReportReviewMessage(config, report, outcome.responseKey, {
			...createReviewerMemberVariables(reviewer),
			...createTargetUserVariables(target),
			...createMessageReportVariables(report, outcome.label)
		});
	}

	/**
	 * Deletes the reported message of a report a moderator resolved, where the server asks for
	 * that. Reviewers can delete reported messages from the report anyway, so this needs no more
	 * than Repaint's own permission. A failure leaves the report resolved.
	 *
	 * @param config The guild configuration.
	 * @param report The resolved report.
	 * @param reviewer The moderator who resolved it.
	 * @returns The report as it is afterwards.
	 */
	private static async _deleteOnResolve(
		config: GuildConfig,
		report: MessageReport,
		reviewer: Member
	): Promise<MessageReport> {
		if (!config.data.message_reports.automation.delete_message_on_resolve) return report;
		if (report.message_deleted) return report;

		// The report still resolves; the message stays for someone who couldn't delete it.
		const channel = await client.fetchChannel(report.channel_id).catch(() => null);
		const refusal = await this.checkDiscordPermission({
			config,
			reviewer,
			action: "Delete",
			channel: channel?.isGuildBased() ? channel : null
		});
		if (refusal) return report;

		try {
			await MessageDeletions.deleteAnnounced(report.message_id, reviewer.id, () =>
				client.deleteChannelMessage(report.channel_id, report.message_id)
			);
		} catch (error) {
			// Already gone: the gateway deletion event records who deleted it.
			if (isDiscordNotFoundError(error)) return report;

			// Only a refusal is something the server can fix.
			if ((error as { status?: unknown }).status === 403)
				BotErrorManager.record({
					code: "50013",
					guildId: config.id,
					channelId: report.channel_id,
					targetId: report.author_id,
					operation: "Delete the message of a resolved report."
				});
			else
				captureError(error, "Delete the message of a resolved report.", {
					guildId: config.id,
					channelId: report.channel_id
				});

			return report;
		}

		AuditLog.record({
			guildId: report.guild_id,
			action: "message_deleted",
			actor: byModerator(reviewer.id),
			targetId: report.author_id,
			channelId: report.channel_id,
			reference: { type: "report", id: report.id },
			count: 1,
			note: "On resolving the report"
		});

		const deleted = await database
			.updateTable("MessageReport")
			.set({
				message_deleted: true,
				message_deleted_by: reviewer.id,
				message_deleted_source: MessageDeletionSource.Reviewer
			})
			.where("guild_id", "=", report.guild_id)
			.where("id", "=", report.id)
			.returningAll()
			.executeTakeFirst();

		return deleted ?? report;
	}

	/**
	 * Checks whether a reviewer may have Repaint do something from a report, where the server
	 * requires Discord permissions for that: the matching command and its permission.
	 *
	 * @param data The guild configuration, the reviewer, the action, and its channel if any.
	 * @returns The refusal to show, or null when they may.
	 */
	public static async checkDiscordPermission(data: {
		config: GuildConfig;
		reviewer: Member;
		action: DelegatedAction;
		channel?: GuildChannel | null;
	}): Promise<ResponseRenderResult | null> {
		const { config, reviewer, action, channel } = data;
		if (!config.data.message_reports.require_discord_permissions) return null;

		const reason = await findMissingDiscordPermission({
			config,
			member: reviewer,
			action,
			channel
		});
		if (!reason) return null;

		return config.render("message_report.missing_discord_permission", {
			...createReviewerMemberVariables(reviewer),
			permission_reason: reason
		});
	}

	/**
	 * Checks whether a member may review reports. Only the configured reviewer roles grant
	 * access; Discord permissions such as Manage Messages don't.
	 *
	 * @param member The member whose access should be checked.
	 * @param config The guild report configuration.
	 * @returns Whether the member has a configured reviewer role.
	 */
	public static canReview(member: Member, config: GuildConfig): boolean {
		const reviewerRoles = config.data.message_reports.reviewer_roles;
		return member.roles.some(roleId => reviewerRoles.includes(roleId));
	}

	/**
	 * Resolves reports against a user banned outside the report workflow.
	 *
	 * @param guildId The guild in which the ban occurred.
	 * @param target The banned user.
	 * @param config The guild configuration.
	 * @returns A promise that resolves after every matching report is completed.
	 */
	public static async resolveExternalBan(
		guildId: Snowflake,
		target: User,
		config: GuildConfig
	): Promise<void> {
		const preservedReportId = ReportState.takePreservedBanReport(guildId, target.id);
		let query = database
			.updateTable("MessageReport")
			.set({
				status: MessageReportStatus.AutoResolved,
				resolved_by: client.user.id,
				resolved_at: new Date(),
				auto_reason: MessageReportAutoReason.AuthorBanned
			})
			.where("guild_id", "=", guildId)
			.where("author_id", "=", target.id)
			.where("status", "=", MessageReportStatus.Pending);

		if (preservedReportId) query = query.where("id", "!=", preservedReportId);

		const reports = await query.returningAll().execute();

		if (reports.length === 0) return;

		for (const report of reports)
			this._recordClosing(report, BY_REPAINT, "Its author was banned");

		const reviewer = await client.fetchGuildMember(guildId, client.user.id).catch(() => null);
		if (!reviewer) return;

		for (const report of reports) {
			const variables = {
				...createReviewerMemberVariables(reviewer),
				...createTargetUserVariables(target),
				...createMessageReportVariables(report, "Auto-Resolved")
			};

			await finishReportReviewMessage(
				config,
				report,
				"message_report.reviewed_auto_resolved",
				variables
			);
		}
	}

	/**
	 * Creates the automatic-disregard timestamp selected by guild configuration.
	 *
	 * @param config The guild configuration containing the expiration duration.
	 * @returns The expiration time, or null when reports do not expire automatically.
	 */
	private static _getAutoDisregardAt(config: GuildConfig): Date | null {
		const raw = config.data.message_reports.auto_disregard_after;
		if (!raw) return null;

		const duration = parseDuration(raw);
		return duration === null ? null : new Date(Date.now() + duration);
	}

	/**
	 * Records a report's closing in the audit log.
	 *
	 * @param report The closed report.
	 * @param actor Who closed it: its reviewer, or Repaint.
	 * @param note Why Repaint closed it, when it did.
	 */
	private static _recordClosing(report: MessageReport, actor: AuditActor, note?: string): void {
		const isResolved =
			report.status === MessageReportStatus.Resolved ||
			report.status === MessageReportStatus.AutoResolved;

		AuditLog.record({
			guildId: report.guild_id,
			action: isResolved ? "report_resolved" : "report_disregarded",
			actor,
			targetId: report.author_id,
			channelId: report.channel_id,
			reference: { type: "report", id: report.id },
			note
		});
	}

	/**
	 * Claims and closes reports whose configured review window has elapsed.
	 *
	 * @returns A promise that resolves after every due report is processed.
	 */
	public static async processExpirations(): Promise<void> {
		const reports = await database
			.updateTable("MessageReport")
			.set({
				status: MessageReportStatus.AutoDisregarded,
				resolved_by: client.user.id,
				resolved_at: new Date(),
				auto_reason: MessageReportAutoReason.Expired
			})
			.where("status", "=", MessageReportStatus.Pending)
			.where("auto_disregard_at", "is not", null)
			.where("auto_disregard_at", "<=", new Date())
			.returningAll()
			.execute();

		for (const report of reports)
			this._recordClosing(report, BY_REPAINT, "Nobody reviewed it in time");

		for (const report of reports) {
			const config = await ConfigManager.getGuildConfig(report.guild_id);
			const [target, reviewer] = await Promise.all([
				client.fetchUser(report.author_id).catch(() => null),
				client.fetchGuildMember(report.guild_id, client.user.id).catch(() => null)
			]);

			if (!target || !reviewer) continue;

			const variables = {
				...createReviewerMemberVariables(reviewer),
				...createTargetUserVariables(target),
				...createMessageReportVariables(report, "Auto-Disregarded")
			};

			await finishReportReviewMessage(
				config,
				report,
				"message_report.reviewed_auto_disregarded",
				variables
			);
		}
	}
}
