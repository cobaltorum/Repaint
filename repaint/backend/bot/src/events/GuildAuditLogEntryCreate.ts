import {
	AuditActorType,
	ModerationSource,
	InfractionAction as InfractionActionValue,
	InfractionAction,
	InfractionFlag
} from "@repaint/database";
import { AuditLogEntry, Events } from "@repaint/discord-core";
import { AuditLogEvent } from "@discordjs/core";
import {
	createEvidenceListVariables,
	createExecutorMemberVariables,
	createInfractionVariables,
	createTargetMemberVariables
} from "@repaint/responses";
import { infractionEvent, AuditLog } from "@lib/AuditLog.js";
import { truncate } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";
import { deleteRemovalJobs } from "@lib/infractions/Punishments.js";
import { InfractionActions } from "@lib/infractions/Management.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { EventListener } from "@handlers/Events.js";
import { InfractionManager } from "@lib/infractions/Infractions.js";
import { MessageDeletions } from "@lib/MessageDeletions.js";
import { RiskManager } from "@lib/detection/managers/RiskManager.js";

/**
 * A moderation action derived from one Discord audit-log entry.
 */
interface NativeInfractionAction {
	/**
	 * The infraction action stored by Repaint.
	 */
	readonly action: InfractionActionValue;

	/**
	 * The timeout expiration recorded by a native mute.
	 */
	readonly expiresAt: Date | null;
}

export default class GuildAuditLogEntryCreate extends EventListener<
	typeof Events.GuildAuditLogEntryCreate
> {
	public constructor() {
		super(Events.GuildAuditLogEntryCreate);
	}

	public async execute(entry: AuditLogEntry): Promise<void> {
		// Any ban, Repaint's included, may purge messages that reports are about.
		if (entry.actionType === AuditLogEvent.MemberBanAdd && entry.targetId)
			MessageDeletions.observeBan(entry.guildId, entry.targetId, entry.userId);

		// Kicks, Repaint's own included, are only known from here.
		if (entry.actionType === AuditLogEvent.MemberKick && entry.targetId)
			RiskManager.memberKicked(entry.guildId, entry.targetId);

		// oxlint-disable-next-line no-empty-function
		return GuildAuditLogEntryCreate._process(entry).catch(() => {});
	}

	/**
	 * Resolves, stores, and logs a supported native moderation action.
	 *
	 * @param entry The audit-log entry being processed.
	 * @returns A promise that resolves after the entry has been handled.
	 */
	private static async _process(entry: AuditLogEntry): Promise<void> {
		if (!entry.userId || !entry.targetId || entry.userId === client.user.id) return;

		const action = GuildAuditLogEntryCreate._resolveAction(entry);
		if (!action) return;

		const config = await ConfigManager.getGuildConfig(entry.guildId);
		if (!config.data.infractions.track_native_punishments) return;

		if (action.action === InfractionAction.Unban) {
			await deleteRemovalJobs(entry.guildId, entry.targetId, InfractionAction.Ban);
		}

		const executor = await client.fetchUser(entry.userId).catch(() => null);

		const infraction = await InfractionManager.storeNativeInfraction(entry.id, {
			guild_id: entry.guildId,
			target_id: entry.targetId,
			executor_id: entry.userId,
			created_at: entry.createdAt,
			expires_at: action.expiresAt,
			action: action.action,
			flag: executor?.bot ? InfractionFlag.Automatic : InfractionFlag.Native,
			reason: entry.reason === null ? null : truncate(entry.reason, 1_024),
			threshold_key: null
		});

		if (!infraction) return;

		AuditLog.record(
			infractionEvent(infraction, {
				type: AuditActorType.Moderator,
				id: entry.userId,
				isReasonHidden: executor?.bot !== false,
				source: executor?.bot ? ModerationSource.Automatic : ModerationSource.Native
			})
		);

		if (!executor) return;

		const target = await client.fetchUser(entry.targetId).catch(() => null);
		if (!target) return;

		const executorMember = client.state.members.get(`${entry.guildId}:${executor.id}`);
		const targetMember = client.state.members.get(`${entry.guildId}:${target.id}`);
		const variables = {
			...createExecutorMemberVariables(executorMember ?? executor),
			...createTargetMemberVariables(targetMember ?? target),
			...createInfractionVariables(infraction),
			// Evidence comes later, through the evidence command.
			...createEvidenceListVariables("infraction_evidence", [])
		};

		InfractionActions.runCustomActions({
			infraction,
			config,
			target: targetMember ?? target,
			executor: executorMember ?? executor
		});

		switch (action.action) {
			case InfractionAction.Mute:
				await InfractionActions.logInfraction("logging.mute_done", config, variables);
				break;

			case InfractionAction.Kick:
				await InfractionActions.logInfraction("logging.kick_done", config, variables);
				break;

			case InfractionAction.Ban:
				await InfractionActions.logInfraction("logging.ban_done", config, variables);
				break;

			case InfractionAction.Unmute:
				await InfractionActions.logInfraction("logging.unmute_done", config, variables);
				break;

			case InfractionAction.Unban:
				await InfractionActions.logInfraction("logging.unban_done", config, variables);
				break;
		}
	}

	/**
	 * Converts a supported Discord audit action into an infraction action.
	 *
	 * @param entry The audit-log entry to inspect.
	 * @returns The resolved native action, or null for an unrelated entry.
	 */
	private static _resolveAction(entry: AuditLogEntry): NativeInfractionAction | null {
		switch (entry.actionType) {
			case AuditLogEvent.MemberKick:
				return {
					action: InfractionAction.Kick,
					expiresAt: null
				};

			case AuditLogEvent.MemberBanAdd:
				return {
					action: InfractionAction.Ban,
					expiresAt: null
				};

			case AuditLogEvent.MemberBanRemove:
				return {
					action: InfractionAction.Unban,
					expiresAt: null
				};

			case AuditLogEvent.MemberUpdate:
				return GuildAuditLogEntryCreate._resolveMemberUpdate(entry);

			default:
				return null;
		}
	}

	/**
	 * Resolves timeout additions and removals from a member-update entry.
	 *
	 * @param entry The member-update audit-log entry.
	 * @returns A native mute or unmute action, or null for another member change.
	 */
	private static _resolveMemberUpdate(entry: AuditLogEntry): NativeInfractionAction | null {
		const timeout = entry.changes.find(
			change => change.key === "communication_disabled_until"
		);
		if (!timeout) return null;

		if (timeout.newValue === null) {
			return {
				action: InfractionAction.Unmute,
				expiresAt: null
			};
		}

		if (typeof timeout.newValue !== "string") return null;

		const expiresAt = new Date(timeout.newValue);
		if (!Number.isFinite(expiresAt.getTime())) return null;

		return {
			action: InfractionAction.Mute,
			expiresAt
		};
	}
}
