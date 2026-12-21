import { PermissionFlagsBits, Snowflake } from "@discordjs/core";
import {
	InfractionAction,
	Infraction,
	InfractionEvidence,
	InfractionFlag,
	InfractionAction as InfractionActionValue,
	InfractionRemovalJob,
	NewInfractionRemovalJob,
	nextId
} from "@repaint/database";
import { Member } from "@repaint/discord-core";
import {
	ResponseRenderResult,
	createEvidenceListVariables,
	createExecutorMemberVariables,
	createInfractionVariables,
	createTargetMemberVariables,
	createTargetUserVariables
} from "@repaint/responses";
import {
	PermanentExpirationRegex,
	parseDuration,
	MaximumMuteDuration,
	MinimumMuteDuration,
	timeoutUntil
} from "@repaint/utils";
import { BY_REPAINT, infractionEvent, AuditLog, byModerator } from "@lib/AuditLog.js";
import { isDiscordNotFoundError, truncate, captureError } from "@lib/Utils.js";
import {
	InfractionExpirationUpdateData,
	InfractionUndoResult,
	formatAuditLogReason,
	renderAuditLogReason,
	isImmune,
	BanOptions,
	KickOptions,
	MuteOptions,
	UnbanOptions,
	UnmuteOptions,
	WarnOptions,
	InfractionManager
} from "@lib/infractions/Infractions.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { EvidenceManager } from "@lib/infractions/Evidence.js";
import { MediaUpload } from "@lib/infractions/MediaUpload.js";
import { CommandResponse } from "@handlers/Commands.js";
import { EvidenceItem } from "@lib/infractions/EvidenceInput.js";
import { client, database } from "@root/Runtime.js";
import { MigrationLock } from "@lib/MigrationLock.js";
import { hasRoleHierarchy } from "@lib/Permissions.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { InfractionActions } from "@lib/infractions/Management.js";
import { AutomaticInfractions } from "@lib/infractions/Automatic.js";
import { ConfigManager } from "@config/ConfigManager.js";

/**
 * The Discord permission each punishment takes from the dashboard, where no command runs: the same
 * one its command asks for by default, and its name in Discord. Cases, member reports, and ban
 * requests share it.
 */
export const PUNISHMENT_PERMISSIONS: Partial<
	Record<InfractionAction, { readonly flag: bigint; readonly name: string }>
> = {
	[InfractionAction.Warn]: {
		flag: PermissionFlagsBits.ModerateMembers,
		name: "Timeout Members"
	},
	[InfractionAction.Mute]: {
		flag: PermissionFlagsBits.ModerateMembers,
		name: "Timeout Members"
	},
	[InfractionAction.Kick]: { flag: PermissionFlagsBits.KickMembers, name: "Kick Members" },
	[InfractionAction.Ban]: { flag: PermissionFlagsBits.BanMembers, name: "Ban Members" }
};

/**
 * Updates an infraction expiration and any corresponding active Discord punishment.
 *
 * @param data The infraction, new expiration, executor, and audit reason.
 * @returns The updated infraction.
 */
export async function updateInfractionExpiration(
	data: InfractionExpirationUpdateData
): Promise<Infraction> {
	const { infraction, expiresAt, executor, reason, config } = data;
	const auditReason = reason
		? truncate(reason, 512)
		: renderAuditLogReason(config, "audit_log.mute_expiration", {
				...createInfractionVariables(infraction),
				...createExecutorMemberVariables(executor)
			});

	if (infraction.action === InfractionAction.Mute) {
		await client.editGuildMember(
			infraction.guild_id,
			infraction.target_id,
			{ communication_disabled_until: timeoutUntil(expiresAt!) },
			{ reason: auditReason }
		);
	}

	return database.transaction().execute(async transaction => {
		const updated = await transaction
			.updateTable("Infraction")
			.set({ expires_at: expiresAt })
			.where("guild_id", "=", infraction.guild_id)
			.where("id", "=", infraction.id)
			.returningAll()
			.executeTakeFirstOrThrow();

		// Timed mutes and temporary bans end through a removal job, which moves with them.
		if (
			infraction.action !== InfractionAction.Ban &&
			infraction.action !== InfractionAction.Mute
		)
			return updated;

		if (expiresAt === null) {
			await transaction
				.deleteFrom("InfractionRemovalJob")
				.where("guild_id", "=", infraction.guild_id)
				.where("infraction_id", "=", infraction.id)
				.execute();
		} else {
			await transaction
				.insertInto("InfractionRemovalJob")
				.values({
					id: await nextId(transaction, infraction.guild_id, "InfractionRemovalJob"),
					guild_id: infraction.guild_id,
					target_id: infraction.target_id,
					expires_at: expiresAt,
					infraction_id: infraction.id,
					infraction_action: infraction.action
				})
				.onConflict(conflict =>
					conflict
						.columns(["guild_id", "infraction_id"])
						.doUpdateSet({ expires_at: expiresAt })
				)
				.executeTakeFirstOrThrow();
		}

		return updated;
	});
}

/**
 * Safely undoes the punishment represented by an infraction.
 *
 * @remarks Warnings require no external action because deleting their record is the undo.
 *
 * @param infraction The infraction whose punishment should be undone.
 * @param executor The member requesting the undo.
 * @param reason The optional audit-log reason.
 * @param config The guild configuration, for the audit log reason used when none is given.
 * @returns Whether the punishment was undone, unsupported, or replaced by a newer action, or
 * that it's a running mute of someone who left, which can't be lifted until they're back.
 */
export async function undoInfractionPunishment(
	infraction: Infraction,
	executor: Member,
	reason: string | null,
	config: GuildConfig
): Promise<InfractionUndoResult> {
	if (infraction.action === InfractionAction.Warn) return "undone";

	if (infraction.action !== InfractionAction.Mute && infraction.action !== InfractionAction.Ban)
		return "unsupported";

	if (!(await isCurrentPunishment(infraction))) return "replaced";

	const auditReason = reason
		? truncate(reason, 512)
		: renderAuditLogReason(config, "audit_log.punishment_undone", {
				...createInfractionVariables(infraction),
				...createExecutorMemberVariables(executor)
			});

	if (infraction.action === InfractionAction.Mute) {
		const member = await client
			.fetchGuildMember(infraction.guild_id, infraction.target_id)
			.catch(error => {
				if (isDiscordNotFoundError(error)) return null;

				throw error;
			});

		// Discord keeps a timeout across leaving and rejoining, but can't lift it while they're gone.
		const isRunning =
			infraction.expires_at !== null && infraction.expires_at.getTime() > Date.now();
		if (!member && isRunning) return "member_left";

		const timeout = member?.communicationDisabledUntil;
		if (!timeout || timeout.getTime() <= Date.now()) return "replaced";

		await client.editGuildMember(
			infraction.guild_id,
			infraction.target_id,
			{ communication_disabled_until: null },
			{ reason: auditReason }
		);
	} else {
		const ban = await client
			.fetchGuildBan(infraction.guild_id, infraction.target_id)
			.catch(error => {
				if (isDiscordNotFoundError(error)) return null;

				throw error;
			});
		if (!ban) return "replaced";

		await client.unbanGuildMember(infraction.guild_id, infraction.target_id, {
			reason: auditReason
		});

		// Deleting an infraction keeps its scheduled unban, so undoing the ban has to cancel it.
		await deleteRemovalJobs(infraction.guild_id, infraction.target_id, InfractionAction.Ban);
	}

	return "undone";
}

/**
 * Checks whether an infraction is still the latest punishment state for its action.
 *
 * @param infraction The mute or ban infraction to inspect.
 * @returns Whether no newer matching punishment or reversal has replaced it.
 */
export async function isCurrentPunishment(infraction: Infraction): Promise<boolean> {
	if (infraction.action !== InfractionAction.Mute && infraction.action !== InfractionAction.Ban)
		return false;

	const opposingAction =
		infraction.action === InfractionAction.Mute
			? InfractionAction.Unmute
			: InfractionAction.Unban;
	const latest = await database
		.selectFrom("Infraction")
		.select("id")
		.where("guild_id", "=", infraction.guild_id)
		.where("target_id", "=", infraction.target_id)
		.where("action", "in", [infraction.action, opposingAction])
		.orderBy("created_at", "desc")
		.orderBy("id", "desc")
		.executeTakeFirst();

	return latest?.id === infraction.id;
}

/**
 * Schedules an infraction removal job in the database.
 *
 * @param data The data required to schedule the removal job.
 * @returns The scheduled removal job.
 */
export async function scheduleInfractionRemoval(
	data: Omit<NewInfractionRemovalJob, "id">
): Promise<InfractionRemovalJob> {
	const id = await nextId(database, data.guild_id, "InfractionRemovalJob");

	return database
		.insertInto("InfractionRemovalJob")
		.values({ ...data, id })
		.returningAll()
		.executeTakeFirstOrThrow();
}

/**
 * Deletes scheduled removals for one target and infraction action.
 *
 * @param guildId The guild containing the target.
 * @param targetId The target user's ID.
 * @param action The action whose removal jobs should be deleted.
 * @returns The number of deleted jobs.
 */
export async function deleteRemovalJobs(
	guildId: Snowflake,
	targetId: Snowflake,
	action: InfractionActionValue
): Promise<bigint> {
	const result = await database
		.deleteFrom("InfractionRemovalJob")
		.where("guild_id", "=", guildId)
		.where("target_id", "=", targetId)
		.where("infraction_action", "=", action)
		.executeTakeFirst();

	return result.numDeletedRows;
}

/**
 * How long a temporary ban Discord refused to lift waits before it's tried again, in milliseconds.
 */
const REMOVAL_RETRY_MS = 60 * 60_000;

/**
 * How a due removal went: the punishment ended, it was already gone, or it has to wait.
 */
type RemovalOutcome = "ended" | "gone" | "waiting";

/**
 * Ends due temporary bans and timed mutes for guilds retained by this process. Each is recorded as
 * an automatic Unban or Unmute, logged, and followed by that action's own configured actions, as if
 * a moderator had lifted it.
 *
 * @remarks Removal jobs are deleted atomically with their automatic infraction record. If
 * multiple processes observe the same job, only the process that deletes it records the
 * automatic action.
 * @returns A promise that resolves after every due local job has been processed.
 */
export async function processRemovalJobs(): Promise<void> {
	// shortcut: one parameter per server, so past about 65,000 servers this needs batching.
	const guildIds = [...client.state.guilds.keys()].filter(id => !MigrationLock.isLocked(id));
	if (!guildIds.length) return;

	// Only rows this job can act on are read, so rows it skips can't fill the page and stall it.
	const jobs = await database
		.selectFrom("InfractionRemovalJob")
		.selectAll()
		.where("expires_at", "<=", new Date())
		.where("infraction_action", "in", [InfractionAction.Ban, InfractionAction.Mute])
		.where("guild_id", "in", guildIds)
		.orderBy("expires_at")
		.limit(100)
		.execute();

	for (const job of jobs) {
		const outcome =
			job.infraction_action === InfractionAction.Mute
				? await endMute(job)
				: await liftBan(job);

		if (outcome === "waiting") continue;

		const reversal = await database.transaction().execute(async transaction => {
			const claimed = await transaction
				.deleteFrom("InfractionRemovalJob")
				.where("guild_id", "=", job.guild_id)
				.where("id", "=", job.id)
				.returning("id")
				.executeTakeFirst();

			if (!claimed || outcome === "gone") return null;

			const isMute = job.infraction_action === InfractionAction.Mute;

			return transaction
				.insertInto("Infraction")
				.values({
					id: await nextId(transaction, job.guild_id, "Infraction"),
					guild_id: job.guild_id,
					target_id: job.target_id,
					executor_id: client.user.id,
					expires_at: null,
					action: isMute ? InfractionAction.Unmute : InfractionAction.Unban,
					flag: InfractionFlag.Automatic,
					reason: isMute ? "Mute expired." : "Temporary ban expired."
				})
				.returningAll()
				.executeTakeFirstOrThrow();
		});

		if (!reversal) continue;

		AuditLog.record(infractionEvent(reversal, BY_REPAINT));
		await announceRemoval(reversal).catch((error: unknown) =>
			captureError(error, "Could not log an expired punishment.", {
				component: "infractions",
				guildId: reversal.guild_id,
				targetId: reversal.target_id
			})
		);
	}
}

/**
 * Lifts an expired temporary ban.
 *
 * @param job The due removal.
 * @returns Whether it was lifted, already gone, or has to wait after Discord refused.
 */
async function liftBan(job: InfractionRemovalJob): Promise<RemovalOutcome> {
	try {
		await client.unbanGuildMember(job.guild_id, job.target_id, {
			reason: "Temporary ban expired."
		});

		return "ended";
	} catch (error) {
		if (isDiscordNotFoundError(error)) return "gone";

		captureError(error, "Failed to remove an expired temporary ban.", {
			component: "infractions",
			jobId: job.id,
			guildId: job.guild_id,
			targetId: job.target_id
		});
		// Tried again later, behind the bans that can be lifted now.
		await delayRemoval(job, new Date(Date.now() + REMOVAL_RETRY_MS));

		return "waiting";
	}
}

/**
 * Checks that an expired mute ended. Discord lifts the timeout itself, so nothing is undone here;
 * a mute a newer mute or an unmute replaced, or one whose record was deleted, ends unrecorded.
 *
 * @param job The due removal.
 * @returns Whether it ended, was replaced, or still runs on Discord and has to wait.
 */
async function endMute(job: InfractionRemovalJob): Promise<RemovalOutcome> {
	const mute = await database
		.selectFrom("Infraction")
		.selectAll()
		.where("guild_id", "=", job.guild_id)
		.where("id", "=", job.infraction_id)
		.executeTakeFirst();

	if (!mute || !(await isCurrentPunishment(mute))) return "gone";

	let member: Member | null;

	try {
		member = await client.fetchGuildMember(job.guild_id, job.target_id, { force: true });
	} catch (error) {
		if (!isDiscordNotFoundError(error)) {
			captureError(error, "Could not check an expired mute.", {
				component: "infractions",
				jobId: job.id,
				guildId: job.guild_id,
				targetId: job.target_id
			});
			await delayRemoval(job, new Date(Date.now() + REMOVAL_RETRY_MS));

			return "waiting";
		}

		// Someone who left keeps the timeout's end date, which passes all the same.
		member = null;
	}

	const timeout = member?.communicationDisabledUntil;

	// Someone set a later end in Discord without Repaint seeing it, so it waits for that.
	if (timeout && timeout.getTime() > Date.now()) {
		await delayRemoval(job, timeout);

		return "waiting";
	}

	return "ended";
}

/**
 * Moves a removal to later.
 *
 * @param job The removal.
 * @param at When it's due now.
 */
async function delayRemoval(job: InfractionRemovalJob, at: Date): Promise<void> {
	await database
		.updateTable("InfractionRemovalJob")
		.set({ expires_at: at })
		.where("guild_id", "=", job.guild_id)
		.where("id", "=", job.id)
		.execute();
}

/**
 * Logs an automatic Unban or Unmute and runs that action's configured actions, as the commands do.
 *
 * @param reversal The automatic infraction.
 */
async function announceRemoval(reversal: Infraction): Promise<void> {
	const config = await ConfigManager.getGuildConfig(reversal.guild_id);
	const executor = client.user;
	const infractionVariables = {
		...createExecutorMemberVariables(executor),
		...createInfractionVariables(reversal),
		...createEvidenceListVariables("infraction_evidence", [])
	};

	if (reversal.action === InfractionAction.Unmute) {
		const target =
			(await client
				.fetchGuildMember(reversal.guild_id, reversal.target_id)
				.catch(() => null)) ?? (await client.fetchUser(reversal.target_id));

		InfractionActions.runInBackground(reversal.guild_id, target.id, () =>
			InfractionActions.logInfraction("logging.unmute_done", config, {
				...infractionVariables,
				...createTargetMemberVariables(target)
			})
		);
		void InfractionActions.runCustomActions({
			infraction: reversal,
			target,
			executor,
			config
		});
		return;
	}

	const target = await client.fetchUser(reversal.target_id);

	InfractionActions.runInBackground(reversal.guild_id, target.id, () =>
		InfractionActions.logInfraction("logging.unban_done", config, {
			...infractionVariables,
			...createTargetUserVariables(target)
		})
	);
	void InfractionActions.runCustomActions({ infraction: reversal, target, executor, config });
}

/**
 * The outcome of a punishment: the response to show, and the infraction when it succeeded.
 */
export interface PunishmentResult {
	/** The rendered success or failure response. */
	readonly response: ResponseRenderResult;

	/** The stored infraction, or null when the punishment did not happen. */
	readonly infraction: Infraction | null;
}

/**
 * Wraps a failure response, since no infraction was stored.
 *
 * @param response The rendered failure response.
 * @returns The failed result.
 */
function failed(response: ResponseRenderResult): PunishmentResult {
	return { response, infraction: null };
}

/**
 * Waits for a purge started with a punishment and stores the evidence it adds, so the
 * punishment's log shows it without being edited later.
 *
 * @param infraction The punishment's infraction.
 * @param authorId Who punished.
 * @param evidence The evidence already stored with it.
 * @param purged The purge, when one was asked for.
 * @returns The evidence variables to log with, or none when the purge added nothing.
 */
async function purgeEvidence(
	infraction: Infraction,
	authorId: Snowflake,
	evidence: readonly InfractionEvidence[],
	purged: Promise<readonly EvidenceItem[]> | undefined
) {
	const items = (await purged) ?? [];
	if (!items.length) return {};

	const added = await EvidenceManager.store({ infraction, authorId, items }).catch(error => {
		captureError(error, "Add a punishment's purge to its evidence.", {
			guildId: infraction.guild_id,
			infractionId: infraction.id
		});
		return [];
	});

	return createEvidenceListVariables("infraction_evidence", [...evidence, ...added]);
}

/**
 * Validates and bans a user from the guild, whether or not they're in it.
 *
 * @remarks A user who isn't in the guild has no roles, so immunity and role hierarchy don't apply,
 * and they aren't notified: Discord refuses most DMs to users who share no server with the bot.
 * Thresholds run either way, though only a ban threshold reaches someone who isn't a member.
 * @param data The data required to perform the ban.
 * @returns The rendered command response.
 */
export async function ban(data: BanOptions): Promise<PunishmentResult> {
	const { target, executor, expiration, reason, config } = data;
	const member = "guildId" in target ? target : null;

	const variables = {
		...createExecutorMemberVariables(executor),
		...createTargetMemberVariables(target)
	};

	if (target.id === executor.id) return failed(config.render("ban.self", variables));
	if (target.id === client.user.id) return failed(config.render("ban.bot", variables));

	if (member && isImmune(member, InfractionAction.Ban, config))
		return failed(config.render("ban.immune", variables));

	if (member && !hasRoleHierarchy(executor, member))
		return failed(config.render("ban.hierarchy", variables));

	const clientMember = await client.fetchGuildMember(executor.guildId, client.user.id);

	if (member && !hasRoleHierarchy(clientMember, member)) {
		BotErrorManager.record({
			code: "50013",
			guildId: config.id,
			targetId: target.id,
			operation: "Could not ban the target: role hierarchy."
		});
		return failed(config.render("ban.bot_hierarchy", variables));
	}

	if (!clientMember.permissions.has(PermissionFlagsBits.BanMembers)) {
		BotErrorManager.record({
			code: "50013",
			guildId: config.id,
			targetId: target.id,
			operation: "Could not ban the target: missing permissions."
		});
		return failed(
			config.render("ban.bot_permission", {
				...variables,
				permission_name: "Ban Members"
			})
		);
	}

	try {
		await client.fetchGuildBan(executor.guildId, target.id);
		return failed(config.render("ban.already_banned", variables));
	} catch (error) {
		if (!isDiscordNotFoundError(error)) throw error;
	}

	if (reason && reason.length > 1_024)
		return failed(config.render("ban.reason_too_long", variables));

	if (config.requiresReason(InfractionAction.Ban) && !reason)
		return failed(config.render("ban.reason_required", variables));

	const effectiveExpiration = expiration ?? config.defaultExpirationFor(InfractionAction.Ban);
	let expirationMs: number | null;

	if (
		effectiveExpiration === null ||
		PermanentExpirationRegex.test(effectiveExpiration.trim())
	) {
		expirationMs = null;
	} else {
		expirationMs = parseDuration(effectiveExpiration);

		if (expirationMs === null || expirationMs <= 0)
			return failed(config.render("ban.invalid_expiration", variables));
	}

	const expiresAt = expirationMs === null ? null : new Date(Date.now() + expirationMs);

	if (expiresAt && Number.isNaN(expiresAt.getTime()))
		return failed(config.render("ban.invalid_expiration", variables));

	const infraction = await InfractionManager.storeInfraction({
		action: InfractionAction.Ban,
		reason,
		guild_id: executor.guildId,
		target_id: target.id,
		expires_at: expiresAt,
		executor_id: executor.id
	});
	const evidence = await EvidenceManager.store({
		infraction,
		authorId: executor.id,
		items: data.evidence ?? []
	});
	const infractionVariables = {
		...createInfractionVariables(infraction),
		...createEvidenceListVariables("infraction_evidence", evidence)
	};

	if (member) {
		await InfractionActions.waitForBackground(executor.guildId, target.id);
		await InfractionActions.sendNotification("ban.user_notify", config, infraction, {
			...variables,
			...infractionVariables
		});
	}

	try {
		// Saved before the ban, so a temporary ban can't be left without its end.
		if (expiresAt)
			await scheduleInfractionRemoval({
				guild_id: executor.guildId,
				target_id: target.id,
				expires_at: expiresAt,
				infraction_id: infraction.id,
				infraction_action: InfractionAction.Ban
			});

		// prettier-ignore
		await client.banGuildMember(executor.guildId, target.id, {}, { 
				reason: formatAuditLogReason(config, executor, infraction) 
			});
	} catch (error) {
		captureError(error, "Could not ban the target.", {
			guildId: config.id,
			targetId: target.id
		});
		await Promise.all([
			InfractionManager.deleteInfraction(infraction),
			deleteRemovalJobs(executor.guildId, target.id, InfractionAction.Ban)
		]);
		return failed(config.render("ban.failed", variables));
	}

	void AutomaticInfractions.processInfractionThresholds({ target, infraction, config });
	void InfractionActions.runCustomActions({ infraction, target, executor, config });
	void AuditLog.record(infractionEvent(infraction, data.actor ?? byModerator(executor.id)));

	// Started once they're punished, so the response never waits for it.
	const purged = data.purge?.();

	InfractionActions.runInBackground(executor.guildId, target.id, async () =>
		InfractionActions.logInfraction("logging.ban_done", config, {
			...variables,
			...infractionVariables,
			...(await purgeEvidence(infraction, executor.id, evidence, purged))
		})
	);

	return {
		response: config.render("ban.done", { ...variables, ...infractionVariables }),
		infraction
	};
}

/**
 * Validates and removes a member from the guild.
 *
 * @param data The data required to perform the kick.
 * @returns The rendered command response.
 */
export async function kick(data: KickOptions): Promise<PunishmentResult> {
	const { target, executor, reason, config } = data;

	const variables = {
		...createExecutorMemberVariables(executor),
		...createTargetMemberVariables(target)
	};

	if (target.id === executor.id) return failed(config.render("kick.self", variables));
	if (target.id === client.user.id) return failed(config.render("kick.bot", variables));

	if (isImmune(target, InfractionAction.Kick, config))
		return failed(config.render("kick.immune", variables));

	if (!hasRoleHierarchy(executor, target))
		return failed(config.render("kick.hierarchy", variables));

	const clientMember = await client.fetchGuildMember(target.guildId, client.user.id);

	if (!hasRoleHierarchy(clientMember, target)) {
		BotErrorManager.record({
			code: "50013",
			guildId: config.id,
			targetId: target.id,
			operation: "Could not kick the target: role hierarchy."
		});
		return failed(config.render("kick.bot_hierarchy", variables));
	}

	if (!clientMember.permissions.has(PermissionFlagsBits.KickMembers)) {
		BotErrorManager.record({
			code: "50013",
			guildId: config.id,
			targetId: target.id,
			operation: "Could not kick the target: missing permissions."
		});
		return failed(
			config.render("kick.bot_permission", {
				...variables,
				permission_name: "Kick Members"
			})
		);
	}

	if (reason && reason.length > 1_024)
		return failed(config.render("kick.reason_too_long", variables));

	if (config.requiresReason(InfractionAction.Kick) && !reason)
		return failed(config.render("kick.reason_required", variables));

	const infraction = await InfractionManager.storeInfraction({
		action: InfractionAction.Kick,
		reason,
		guild_id: target.guildId,
		target_id: target.id,
		executor_id: executor.id,
		expires_at: null
	});
	const evidence = await EvidenceManager.store({
		infraction,
		authorId: executor.id,
		items: data.evidence ?? []
	});
	const infractionVariables = {
		...createInfractionVariables(infraction),
		...createEvidenceListVariables("infraction_evidence", evidence)
	};

	await InfractionActions.waitForBackground(target.guildId, target.id);
	await InfractionActions.sendNotification("kick.user_notify", config, infraction, {
		...variables,
		...infractionVariables
	});

	try {
		await client.removeGuildMember(target.guildId, target.id, {
			reason: formatAuditLogReason(config, executor, infraction)
		});
	} catch (error) {
		captureError(error, "Could not kick the target.", {
			guildId: config.id,
			targetId: target.id
		});
		await InfractionManager.deleteInfraction(infraction);
		return failed(config.render("kick.failed", variables));
	}

	AutomaticInfractions.processInfractionThresholds({ target, infraction, config });
	InfractionActions.runCustomActions({ infraction, target, executor, config });

	AuditLog.record(infractionEvent(infraction, data.actor ?? byModerator(executor.id)));

	// Started once they're punished, so the response never waits for it.
	const purged = data.purge?.();

	InfractionActions.runInBackground(target.guildId, target.id, async () =>
		InfractionActions.logInfraction("logging.kick_done", config, {
			...variables,
			...infractionVariables,
			...(await purgeEvidence(infraction, executor.id, evidence, purged))
		})
	);

	return {
		response: config.render("kick.done", { ...variables, ...infractionVariables }),
		infraction
	};
}

/**
 * Validates and applies a Discord communication timeout.
 *
 * @param data The data required to perform the mute.
 * @returns The rendered command response.
 */
export async function mute(data: MuteOptions): Promise<PunishmentResult> {
	const { target, executor, expiration, reason, config } = data;

	const variables = {
		...createExecutorMemberVariables(executor),
		...createTargetMemberVariables(target)
	};

	if (target.id === executor.id) return failed(config.render("mute.self", variables));
	if (target.id === client.user.id) return failed(config.render("mute.bot", variables));
	if (target.permissions.has(PermissionFlagsBits.Administrator))
		return failed(config.render("mute.admin", variables));

	if (isImmune(target, InfractionAction.Mute, config))
		return failed(config.render("mute.immune", variables));

	if (!hasRoleHierarchy(executor, target))
		return failed(config.render("mute.hierarchy", variables));

	const clientMember = await client.fetchGuildMember(target.guildId, client.user.id);

	if (!hasRoleHierarchy(clientMember, target)) {
		BotErrorManager.record({
			code: "50013",
			guildId: config.id,
			targetId: target.id,
			operation: "Could not mute the target: role hierarchy."
		});
		return failed(config.render("mute.bot_hierarchy", variables));
	}

	if (!clientMember.permissions.has(PermissionFlagsBits.ModerateMembers)) {
		BotErrorManager.record({
			code: "50013",
			guildId: config.id,
			targetId: target.id,
			operation: "Could not mute the target: missing permissions."
		});
		return failed(
			config.render("mute.bot_permission", {
				...variables,
				permission_name: "Moderate Members"
			})
		);
	}

	if (reason && reason.length > 1_024)
		return failed(config.render("mute.reason_too_long", variables));

	if (config.requiresReason(InfractionAction.Mute) && !reason)
		return failed(config.render("mute.reason_required", variables));

	const effectiveExpiration = expiration ?? config.defaultExpirationFor(InfractionAction.Mute);

	if (effectiveExpiration === null)
		return failed(config.render("mute.expiration_required", variables));

	const expirationMs = PermanentExpirationRegex.test(effectiveExpiration.trim())
		? null
		: parseDuration(effectiveExpiration);

	if (
		expirationMs === null ||
		expirationMs < MinimumMuteDuration ||
		expirationMs > MaximumMuteDuration
	)
		return failed(config.render("mute.invalid_expiration", variables));

	const expiresAt = new Date(Date.now() + expirationMs);
	const infraction = await InfractionManager.storeInfraction({
		action: InfractionAction.Mute,
		reason,
		guild_id: target.guildId,
		target_id: target.id,
		executor_id: executor.id,
		expires_at: expiresAt
	});

	try {
		await client.editGuildMember(
			target.guildId,
			target.id,
			{ communication_disabled_until: timeoutUntil(expiresAt) },
			{ reason: formatAuditLogReason(config, executor, infraction) }
		);
	} catch (error) {
		captureError(error, "Could not mute the target.", {
			guildId: config.id,
			targetId: target.id
		});
		await InfractionManager.deleteInfraction(infraction);
		return failed(config.render("mute.failed", variables));
	}

	const evidence = await EvidenceManager.store({
		infraction,
		authorId: executor.id,
		items: data.evidence ?? []
	});
	const infractionVariables = {
		...createInfractionVariables(infraction),
		...createEvidenceListVariables("infraction_evidence", evidence)
	};

	AutomaticInfractions.processInfractionThresholds({ target, infraction, config });
	InfractionActions.runCustomActions({ infraction, target, executor, config });

	AuditLog.record(infractionEvent(infraction, data.actor ?? byModerator(executor.id)));

	// Started once they're punished, so the response never waits for it.
	const purged = data.purge?.();

	InfractionActions.runInBackground(target.guildId, target.id, async () => {
		await InfractionActions.sendNotification("mute.user_notify", config, infraction, {
			...variables,
			...infractionVariables
		});
		await InfractionActions.logInfraction("logging.mute_done", config, {
			...variables,
			...infractionVariables,
			...(await purgeEvidence(infraction, executor.id, evidence, purged))
		});
	});

	return {
		response: config.render("mute.done", { ...variables, ...infractionVariables }),
		infraction
	};
}

/**
 * Validates and removes a user's guild ban.
 *
 * @param data The data required to remove the ban.
 * @returns The rendered command response.
 */
export async function unban(data: UnbanOptions): Promise<PunishmentResult> {
	const { target, executor, reason, config } = data;

	const variables = {
		...createExecutorMemberVariables(executor),
		...createTargetUserVariables(target)
	};

	const clientMember = await client.fetchGuildMember(executor.guildId, client.user.id);

	if (!clientMember.permissions.has(PermissionFlagsBits.BanMembers)) {
		BotErrorManager.record({
			code: "50013",
			guildId: config.id,
			targetId: target.id,
			operation: "Could not unban the target: missing permissions."
		});
		return failed(
			config.render("unban.bot_permission", {
				...variables,
				permission_name: "Ban Members"
			})
		);
	}

	try {
		await client.fetchGuildBan(executor.guildId, target.id);
	} catch (error) {
		if (!isDiscordNotFoundError(error)) throw error;

		return failed(config.render("unban.not_banned", variables));
	}

	if (reason && reason.length > 1_024)
		return failed(config.render("unban.reason_too_long", variables));

	if (config.requiresReason(InfractionAction.Unban) && !reason)
		return failed(config.render("unban.reason_required", variables));

	const infraction = await InfractionManager.storeInfraction({
		action: InfractionAction.Unban,
		reason,
		guild_id: executor.guildId,
		target_id: target.id,
		executor_id: executor.id,
		expires_at: null
	});

	try {
		await client.unbanGuildMember(executor.guildId, target.id, {
			reason: formatAuditLogReason(config, executor, infraction)
		});
	} catch (error) {
		captureError(error, "Could not unban the target.", {
			guildId: config.id,
			targetId: target.id
		});
		await InfractionManager.deleteInfraction(infraction);
		return failed(config.render("unban.failed", variables));
	}

	await deleteRemovalJobs(executor.guildId, target.id, InfractionAction.Ban);

	const evidence = await EvidenceManager.store({
		infraction,
		authorId: executor.id,
		items: data.evidence ?? []
	});
	const infractionVariables = {
		...createInfractionVariables(infraction),
		...createEvidenceListVariables("infraction_evidence", evidence)
	};

	InfractionActions.runInBackground(executor.guildId, target.id, () =>
		InfractionActions.logInfraction("logging.unban_done", config, {
			...variables,
			...infractionVariables
		})
	);

	InfractionActions.runCustomActions({ infraction, target, executor, config });

	AuditLog.record(infractionEvent(infraction, data.actor ?? byModerator(executor.id)));

	return {
		response: config.render("unban.done", { ...variables, ...infractionVariables }),
		infraction
	};
}

/**
 * Validates and removes a member's Discord communication timeout.
 *
 * @param data The data required to remove the mute.
 * @returns The rendered command response.
 */
export async function unmute(data: UnmuteOptions): Promise<PunishmentResult> {
	const { target, executor, reason, config } = data;

	const variables = {
		...createExecutorMemberVariables(executor),
		...createTargetMemberVariables(target)
	};

	if (target.id === executor.id) return failed(config.render("unmute.self", variables));
	if (target.id === client.user.id) return failed(config.render("unmute.bot", variables));

	if (!hasRoleHierarchy(executor, target))
		return failed(config.render("unmute.hierarchy", variables));

	const clientMember = await client.fetchGuildMember(target.guildId, client.user.id);

	if (!hasRoleHierarchy(clientMember, target)) {
		BotErrorManager.record({
			code: "50013",
			guildId: config.id,
			targetId: target.id,
			operation: "Could not unmute the target: role hierarchy."
		});
		return failed(config.render("unmute.bot_hierarchy", variables));
	}

	if (!clientMember.permissions.has(PermissionFlagsBits.ModerateMembers)) {
		BotErrorManager.record({
			code: "50013",
			guildId: config.id,
			targetId: target.id,
			operation: "Could not unmute the target: missing permissions."
		});
		return failed(
			config.render("unmute.bot_permission", {
				...variables,
				permission_name: "Moderate Members"
			})
		);
	}

	if (
		!target.communicationDisabledUntil ||
		target.communicationDisabledUntil.getTime() <= Date.now()
	)
		return failed(config.render("unmute.not_muted", variables));

	if (reason && reason.length > 1_024)
		return failed(config.render("unmute.reason_too_long", variables));

	if (config.requiresReason(InfractionAction.Unmute) && !reason)
		return failed(config.render("unmute.reason_required", variables));

	const infraction = await InfractionManager.storeInfraction({
		action: InfractionAction.Unmute,
		reason,
		guild_id: target.guildId,
		target_id: target.id,
		executor_id: executor.id,
		expires_at: null
	});

	try {
		await client.editGuildMember(
			target.guildId,
			target.id,
			{ communication_disabled_until: null },
			{ reason: formatAuditLogReason(config, executor, infraction) }
		);
	} catch (error) {
		captureError(error, "Could not unmute the target.", {
			guildId: config.id,
			targetId: target.id
		});
		await InfractionManager.deleteInfraction(infraction);
		return failed(config.render("unmute.failed", variables));
	}

	const evidence = await EvidenceManager.store({
		infraction,
		authorId: executor.id,
		items: data.evidence ?? []
	});
	const infractionVariables = {
		...createInfractionVariables(infraction),
		...createEvidenceListVariables("infraction_evidence", evidence)
	};

	InfractionActions.runInBackground(target.guildId, target.id, async () => {
		await InfractionActions.sendNotification("unmute.user_notify", config, infraction, {
			...variables,
			...infractionVariables
		});
		await InfractionActions.logInfraction("logging.unmute_done", config, {
			...variables,
			...infractionVariables
		});
	});

	InfractionActions.runCustomActions({ infraction, target, executor, config });

	AuditLog.record(infractionEvent(infraction, data.actor ?? byModerator(executor.id)));

	return {
		response: config.render("unmute.done", { ...variables, ...infractionVariables }),
		infraction
	};
}

/**
 * Validates and stores a warning.
 *
 * @param data The data required to issue the warning.
 * @returns The rendered command response.
 */
export async function warn(data: WarnOptions): Promise<PunishmentResult> {
	const { target, executor, expiration, reason, config } = data;

	const variables = {
		...createExecutorMemberVariables(executor),
		...createTargetMemberVariables(target)
	};

	if (target.id === executor.id) return failed(config.render("warn.self", variables));
	if (target.id === client.user.id) return failed(config.render("warn.bot", variables));

	if (isImmune(target, InfractionAction.Warn, config))
		return failed(config.render("warn.immune", variables));

	if (!hasRoleHierarchy(executor, target))
		return failed(config.render("warn.hierarchy", variables));

	if (reason && reason.length > 1_024)
		return failed(config.render("warn.reason_too_long", variables));

	if (config.requiresReason(InfractionAction.Warn) && !reason)
		return failed(config.render("warn.reason_required", variables));

	const effectiveExpiration = expiration ?? config.defaultExpirationFor(InfractionAction.Warn);
	let expirationMs: number | null = null;

	if (
		effectiveExpiration !== null &&
		!PermanentExpirationRegex.test(effectiveExpiration.trim())
	) {
		expirationMs = parseDuration(effectiveExpiration);

		if (expirationMs === null)
			return failed(config.render("warn.invalid_expiration", variables));
	}

	const expiresAt = expirationMs === null ? null : new Date(Date.now() + expirationMs);
	const infraction = await InfractionManager.storeInfraction({
		action: InfractionAction.Warn,
		reason,
		guild_id: target.guildId,
		target_id: target.id,
		expires_at: expiresAt,
		executor_id: executor.id
	});

	const evidence = await EvidenceManager.store({
		infraction,
		authorId: executor.id,
		items: data.evidence ?? []
	});
	const infractionVariables = {
		...createInfractionVariables(infraction),
		...createEvidenceListVariables("infraction_evidence", evidence)
	};

	AutomaticInfractions.processInfractionThresholds({ target, infraction, config });
	InfractionActions.runCustomActions({ infraction, target, executor, config });

	AuditLog.record(infractionEvent(infraction, data.actor ?? byModerator(executor.id)));

	// Started once they're punished, so the response never waits for it.
	const purged = data.purge?.();

	InfractionActions.runInBackground(target.guildId, target.id, async () => {
		await InfractionActions.sendNotification("warn.user_notify", config, infraction, {
			...variables,
			...infractionVariables
		});
		await InfractionActions.logInfraction("logging.warn_done", config, {
			...variables,
			...infractionVariables,
			...(await purgeEvidence(infraction, executor.id, evidence, purged))
		});
	});

	return {
		response: config.render("warn.done", { ...variables, ...infractionVariables }),
		infraction
	};
}

/**
 * Gives a punishment while its files download, and saves them once it's given.
 *
 * @param data The punishment's files, who's giving it, and the server's configuration.
 * @param punish Gives the punishment.
 * @returns The punishment's response, followed by another when files couldn't be saved.
 */
async function withMedia(
	data: {
		readonly media?: MediaUpload;
		readonly executor: Member;
		readonly config: GuildConfig;
	},
	punish: () => Promise<PunishmentResult>
): Promise<CommandResponse> {
	const { media } = data;
	if (!media) return (await punish()).response;

	let infraction: Infraction | null = null;
	void media.start();

	try {
		const result = await punish();
		infraction = result.infraction;

		return infraction
			? {
					...result.response,
					followUp: saveMedia({ ...data, media, infraction })
				}
			: result.response;
	} finally {
		if (!infraction) void media.finish(null);
	}
}

/**
 * Saves a punishment's files and shows them in its log.
 *
 * @param data The files, the infraction, who gave it, and the server's configuration.
 * @returns The response naming the files that couldn't be saved, or null when all were. It never
 * rejects.
 */
async function saveMedia(data: {
	readonly media: MediaUpload;
	readonly infraction: Infraction;
	readonly executor: Member;
	readonly config: GuildConfig;
}): Promise<ResponseRenderResult | null> {
	const { media, executor, config } = data;
	const { guild_id: guildId, id, target_id: targetId } = data.infraction;

	try {
		const result = await media.finish(data.infraction);

		if (result.stored.length) {
			// The log has to be sent before it can be edited to show the files.
			await InfractionActions.waitForBackground(guildId, targetId);

			const infraction = await InfractionManager.getGuildInfraction(guildId, id);
			if (infraction)
				await EvidenceManager.add({
					infraction,
					executor,
					items: [],
					media: result.stored,
					config
				});
		}

		return result.failed.length ? media.renderFailure(id, result.failed) : null;
	} catch (error) {
		captureError(error, "Show a punishment's files in its log.", {
			guildId,
			infractionId: id
		});
		return null;
	}
}

export class ModerationManager {
	/**
	 * Performs the shared ban workflow for any invocation source.
	 *
	 * @param data The data required to perform the ban.
	 * @returns The rendered command response.
	 */
	public static async ban(data: BanOptions): Promise<CommandResponse> {
		return withMedia(data, () => ban(data));
	}

	/**
	 * Performs the shared kick workflow for any invocation source.
	 *
	 * @param data The data required to perform the kick.
	 * @returns The rendered command response.
	 */
	public static async kick(data: KickOptions): Promise<CommandResponse> {
		return withMedia(data, () => kick(data));
	}

	/**
	 * Performs the shared mute workflow for any invocation source.
	 *
	 * @param data The data required to perform the mute.
	 * @returns The rendered command response.
	 */
	public static async mute(data: MuteOptions): Promise<CommandResponse> {
		return withMedia(data, () => mute(data));
	}

	/**
	 * Performs the shared unban workflow for any invocation source.
	 *
	 * @param data The data required to perform the unban.
	 * @returns The rendered command response.
	 */
	public static async unban(data: UnbanOptions): Promise<CommandResponse> {
		return withMedia(data, () => unban(data));
	}

	/**
	 * Performs the shared unmute workflow for any invocation source.
	 *
	 * @param data The data required to perform the unmute.
	 * @returns The rendered command response.
	 */
	public static async unmute(data: UnmuteOptions): Promise<CommandResponse> {
		return withMedia(data, () => unmute(data));
	}

	/**
	 * Performs the shared warn workflow for any invocation source.
	 *
	 * @param data The data required to issue the warning.
	 * @returns The rendered command response.
	 */
	public static async warn(data: WarnOptions): Promise<CommandResponse> {
		return withMedia(data, () => warn(data));
	}
}
