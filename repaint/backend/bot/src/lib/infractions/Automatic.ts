import { InfractionAction, InfractionFlag, AuditActorType, Infraction } from "@repaint/database";
import { z } from "zod";
import {
	createEvidenceListVariables,
	createExecutorMemberVariables,
	createInfractionVariables,
	createTargetMemberVariables
} from "@repaint/responses";
import { parseDuration, timeoutUntil } from "@repaint/utils";
import { Member, User } from "@repaint/discord-core";
import ms from "ms";
import { infractionEvent, AuditLog } from "@lib/AuditLog.js";
import { captureError } from "@lib/Utils.js";
import { sendActionMessage, applyRoleAction } from "@lib/Actions.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import {
	AutomaticInfractionResponses,
	formatAuditLogReason,
	isImmune,
	AutomaticInfractionData,
	AutomaticInfractionExecutionData,
	InfractionThresholdProcessingData,
	InfractionManager
} from "@lib/infractions/Infractions.js";
import { client, database } from "@root/Runtime.js";
import { scheduleInfractionRemoval } from "@lib/infractions/Punishments.js";
import { InfractionActions } from "@lib/infractions/Management.js";
import { GuildConfig } from "@config/GuildConfig.js";

/**
 * What a threshold counted when it punished, kept on its punishment so that removing one of those
 * infractions can undo it. It's the threshold as it was then: the settings may change afterwards.
 */
export const ThresholdBasisSchema = z.object({
	/** The punishment it counted. */
	action: z.enum(InfractionAction),

	/** Whether it counted automatic infractions or moderators'. */
	type: z.enum(["Automatic", "Manual"]),

	/** How many it takes. */
	count: z.number().int().min(1),

	/** The time they must fall within, in milliseconds, or null for any time. */
	window_ms: z.number().int().positive().nullable(),

	/** When the oldest one it counted was created. */
	since: z.iso.datetime(),

	/** The infractions it counted. */
	counted: z.array(z.number().int().positive()).min(1)
});

/**
 * What a threshold counted when it punished.
 */
export type ThresholdBasis = z.output<typeof ThresholdBasisSchema>;

/**
 * Describes what a threshold counted.
 *
 * @param threshold The threshold that punished.
 * @param action The punishment it counted.
 * @param counted The infractions it counted, in any order.
 * @returns The basis kept on its punishment.
 */
export function describeBasis(
	threshold: {
		readonly type: "Automatic" | "Manual";
		readonly count: number;
		readonly time_window?: number;
	},
	action: InfractionAction,
	counted: readonly { readonly id: number; readonly created_at: Date }[]
): ThresholdBasis {
	return {
		action,
		type: threshold.type,
		count: threshold.count,
		window_ms: threshold.time_window ?? null,
		since: new Date(
			Math.min(...counted.map(entry => entry.created_at.getTime()))
		).toISOString(),
		counted: counted.map(entry => entry.id)
	};
}

/**
 * Checks whether infractions still reach a threshold: enough of them, close enough together.
 *
 * @param basis The threshold.
 * @param createdAt When each of the infractions it could count was created.
 * @returns Whether it's reached.
 */
export function isStillReached(
	basis: Pick<ThresholdBasis, "count" | "window_ms">,
	createdAt: readonly Date[]
): boolean {
	if (createdAt.length < basis.count) return false;

	const window = basis.window_ms;

	if (window === null) return true;

	const times = createdAt.map(date => date.getTime()).sort((first, second) => first - second);

	return times.some((time, index) => {
		const last = times[index + basis.count - 1];

		return last !== undefined && last - time <= window;
	});
}

/**
 * Gets the infraction flags a threshold of one type counts. Moderators' quick actions count as
 * manual.
 *
 * @param type The threshold's type.
 * @returns The flags, where null is a moderator's command.
 */
export function countedFlags(type: ThresholdBasis["type"]): readonly (InfractionFlag | null)[] {
	return type === "Automatic" ? [InfractionFlag.Automatic] : [null, InfractionFlag.Quick];
}

/**
 * A threshold a new infraction reached, and the infractions it counted.
 */
interface ReachedThreshold {
	/** The threshold. */
	readonly threshold: ConfiguredThreshold;

	/** The infractions it counted, newest first. */
	readonly counted: readonly { readonly id: number; readonly created_at: Date }[];
}

/**
 * A threshold as the guild's config holds it.
 */
type ConfiguredThreshold = GuildConfig["data"]["infractions"]["thresholds"][number];

export class AutomaticInfractions {
	/**
	 * Records and executes a punishment issued by an automated Repaint system.
	 *
	 * @remarks A user who isn't in the guild can be banned, as with a manual ban: immunity doesn't
	 * apply and they aren't notified. Thresholds still run, as far as their punishments reach
	 * someone who left.
	 * @param data The punishment and its execution context.
	 * @returns The stored infraction, or null when the member's roles make them immune to it.
	 * @throws Error If anything other than a ban targets a user who isn't in the guild.
	 */
	public static async issueAutomaticInfraction(
		data: AutomaticInfractionData
	): Promise<Infraction | null> {
		const {
			target,
			action,
			reason,
			expiresAt,
			config,
			thresholdKey = null,
			thresholdBasis = null,
			deleteMessageSeconds = 0,
			notifyTarget = null
		} = data;
		const member = "guildId" in target ? target : null;
		const guildId = config.id;

		if (!member && action !== InfractionAction.Ban)
			throw new Error(
				`An automatic ${action.toLowerCase()} needs the target in the server.`
			);

		if (member && isImmune(member, action, config)) return null;

		const executor = await client.fetchGuildMember(guildId, client.user.id);
		const infraction = await InfractionManager.storeInfraction({
			action,
			reason,
			guild_id: guildId,
			target_id: target.id,
			executor_id: client.user.id,
			expires_at: expiresAt,
			flag: InfractionFlag.Automatic,
			threshold_key: thresholdKey,
			threshold_basis: thresholdBasis
		});
		const variables = {
			...createExecutorMemberVariables(executor),
			...createTargetMemberVariables(target),
			...createInfractionVariables(infraction),
			// Evidence comes later, through the evidence command.
			...createEvidenceListVariables("infraction_evidence", [])
		};
		const responses = AutomaticInfractionResponses[action];

		// A user who isn't in the guild usually can't be messaged, and has nothing to be told about.
		if (member && (action === InfractionAction.Kick || action === InfractionAction.Ban)) {
			// Anything still being sent to them goes first: once removed, they can't be messaged.
			await InfractionActions.waitForBackground(guildId, target.id);
			await InfractionActions.sendNotification(
				responses.notification,
				config,
				infraction,
				variables,
				notifyTarget
			);
		}

		try {
			await AutomaticInfractions._applyAutomaticInfraction({
				target,
				executor,
				infraction,
				deleteMessageSeconds,
				config
			});
		} catch (error) {
			await InfractionManager.deleteInfraction(infraction);
			throw error;
		}

		AuditLog.record(infractionEvent(infraction, data.actor));

		// The punishment happened, so what follows it fails on its own: the caller still gets the
		// infraction, which undoing it later needs.
		try {
			if (action === InfractionAction.Ban && expiresAt)
				await scheduleInfractionRemoval({
					guild_id: guildId,
					target_id: target.id,
					expires_at: expiresAt,
					infraction_id: infraction.id,
					infraction_action: InfractionAction.Ban
				});

			// Notifying and logging don't hold up whatever runs next, such as an automod action.
			InfractionActions.runInBackground(guildId, target.id, async () => {
				if (action === InfractionAction.Warn || action === InfractionAction.Mute)
					await InfractionActions.sendNotification(
						responses.notification,
						config,
						infraction,
						variables,
						notifyTarget
					);

				await InfractionActions.logInfraction(responses.log, config, variables);
			});

			if (data.runActions ?? !data.automod)
				void InfractionActions.runCustomActions({
					infraction,
					target,
					executor,
					config
				});

			if (thresholdKey === null)
				await AutomaticInfractions.processInfractionThresholds({
					target,
					infraction,
					config,
					automod: data.automod
				});
		} catch (error) {
			captureError(error, "Finish an automatic punishment.", {
				guildId,
				targetId: target.id
			});
		}

		return infraction;
	}

	/**
	 * Applies the Discord action represented by an automatic infraction.
	 *
	 * @param data The automatic infraction and its Discord execution context.
	 */
	private static async _applyAutomaticInfraction(
		data: AutomaticInfractionExecutionData
	): Promise<void> {
		const { target, executor, infraction, deleteMessageSeconds, config } = data;
		const { guildId } = executor;
		const reason = formatAuditLogReason(config, executor, infraction);

		switch (infraction.action) {
			case InfractionAction.Warn:
				return;

			case InfractionAction.Mute:
				await client.editGuildMember(
					guildId,
					target.id,
					{ communication_disabled_until: timeoutUntil(infraction.expires_at!) },
					{ reason }
				);
				return;

			case InfractionAction.Kick:
				await client.removeGuildMember(guildId, target.id, { reason });
				return;

			case InfractionAction.Ban:
				await client.banGuildMember(
					guildId,
					target.id,
					{ delete_message_seconds: deleteMessageSeconds },
					{ reason }
				);
				return;
		}
	}

	/**
	 * Finds the strongest threshold reached by a newly stored infraction.
	 *
	 * Only timestamps needed by the largest matching threshold are loaded. Moderator-issued quick
	 * actions count as manual infractions, while native infractions do not count toward either.
	 *
	 * @param infraction The newly stored infraction.
	 * @param config The guild configuration containing the thresholds.
	 * @returns The strongest eligible threshold and the infractions it counted, or null when no
	 * threshold should run.
	 */
	public static async checkInfractionThresholds(
		infraction: Infraction,
		config: GuildConfig
	): Promise<ReachedThreshold | null> {
		if (infraction.flag === InfractionFlag.Native) return null;

		const type = infraction.flag === InfractionFlag.Automatic ? "Automatic" : "Manual";

		const thresholds = config.data.infractions.thresholds.filter(
			threshold => threshold.action === infraction.action && threshold.type === type
		);

		if (!thresholds.length) return null;

		let maximumCount = 0;
		let maximumWindow = 0;
		let hasUnboundedWindow = false;

		for (const threshold of thresholds) {
			if (threshold.count > maximumCount) maximumCount = threshold.count;

			if (threshold.time_window === undefined) {
				hasUnboundedWindow = true;
			} else if (threshold.time_window > maximumWindow) {
				maximumWindow = threshold.time_window;
			}
		}

		let query = database
			.selectFrom("Infraction")
			.select(["id", "created_at"])
			.where("guild_id", "=", infraction.guild_id)
			.where("target_id", "=", infraction.target_id)
			.where("action", "=", infraction.action)
			.where("created_at", "<=", infraction.created_at)
			.orderBy("created_at", "desc")
			.limit(maximumCount);

		if (type === "Automatic") {
			query = query.where("flag", "=", InfractionFlag.Automatic);
		} else {
			query = query.where(expression =>
				expression.or([
					expression("flag", "is", null),
					expression("flag", "=", InfractionFlag.Quick)
				])
			);
		}

		if (!hasUnboundedWindow)
			query = query.where(
				"created_at",
				">=",
				new Date(infraction.created_at.getTime() - maximumWindow)
			);

		const history = await query.execute();
		const newestTimestamp = infraction.created_at.getTime();
		let selected: ConfiguredThreshold | null = null;

		for (const threshold of thresholds) {
			const oldestRequiredInfraction = history[threshold.count - 1];
			if (!oldestRequiredInfraction) continue;

			if (
				threshold.time_window !== undefined &&
				newestTimestamp - oldestRequiredInfraction.created_at.getTime() >
					threshold.time_window
			)
				continue;

			if (
				selected === null ||
				AutomaticInfractions._isStrongerThreshold(threshold, selected)
			)
				selected = threshold;
		}

		if (!selected) return null;

		const reached = { threshold: selected, counted: history.slice(0, selected.count) };

		if (selected.repeat_punishment) return reached;
		if (await AutomaticInfractions._wasThresholdRecentlyApplied(infraction, selected))
			return null;

		return reached;
	}

	/**
	 * Applies the strongest automatic punishment reached by an infraction.
	 *
	 *
	 * @param data The target, stored infraction, and guild configuration.
	 */
	public static async processInfractionThresholds(
		data: InfractionThresholdProcessingData
	): Promise<unknown> {
		const { target, infraction, config } = data;

		let reached: ReachedThreshold | null;

		try {
			reached = await AutomaticInfractions.checkInfractionThresholds(infraction, config);
		} catch (error) {
			captureError(error, "Could not evaluate an infraction threshold.", {
				guildId: infraction.guild_id
			});
			return;
		}

		if (!reached) return;

		const { threshold } = reached;

		try {
			await database
				.insertInto("ThresholdRun")
				.values({
					guild_id: infraction.guild_id,
					target_id: infraction.target_id,
					threshold_id: threshold.id
				})
				.execute();
		} catch (error) {
			captureError(error, "Could not record an infraction threshold run.", {
				guildId: infraction.guild_id,
				targetId: target.id
			});
			return;
		}

		await AutomaticInfractions._runThresholdActions({
			target,
			threshold,
			infraction,
			basis: describeBasis(threshold, infraction.action, reached.counted),
			config,
			automod: data.automod
		});
	}

	/**
	 * Runs a reached threshold's actions in order. A failed action is reported and doesn't stop the
	 * ones after it. Someone who left can still be banned and posted about, but nothing else.
	 *
	 * @param data The threshold, the infraction that reached it, and what it counted.
	 */
	private static async _runThresholdActions(data: {
		target: Member | User;
		threshold: ConfiguredThreshold;
		infraction: Infraction;
		basis: ThresholdBasis;
		config: GuildConfig;
		automod?: boolean;
	}): Promise<void> {
		const { threshold, infraction, config } = data;
		let target = data.target;
		let variables: Record<string, unknown> | null = null;

		for (const [index, action] of threshold.actions.entries()) {
			const member = "guildId" in target ? target : null;

			try {
				switch (action.type) {
					case "CreateInfractions":
						await AutomaticInfractions._issueThresholdInfractions({
							...data,
							target,
							action
						});

						// A kick or ban leaves no member for later actions.
						if (member && (action.kick || action.ban)) target = member.user;
						break;
					case "AddRoles":
					case "RemoveRoles":
					case "SetRoles":
						if (!member) break;

						// Later actions build on the updated roles, since each update replaces the whole list.
						target = await applyRoleAction({
							guildId: config.id,
							member,
							type: action.type,
							roles: action.roles,
							reason: "Infraction threshold reached."
						});
						break;
					case "CreateMessage":
					case "DirectMessage": {
						if (action.type === "DirectMessage" && !member) break;

						variables ??= {
							...createExecutorMemberVariables(
								await client.fetchGuildMember(config.id, client.user.id)
							),
							...createTargetMemberVariables(data.target),
							...createInfractionVariables(infraction),
							threshold_count: threshold.count,
							threshold_window: threshold.time_window
								? ms(threshold.time_window, { long: true })
								: null,
							threshold_action: threshold.action,
							threshold_type: threshold.type
						};

						const response = config.renderInfractionActionMessage({
							key: `threshold:${threshold.id}:${index}`,
							variables
						});

						if (response?.status === "invalid")
							BotErrorManager.record({
								code: "invalid_response",
								guildId: config.id,
								targetId: target.id,
								operation: "Render an infraction threshold message."
							});

						if (response?.status !== "ready") break;

						if (action.type === "DirectMessage") {
							// oxlint-disable-next-line no-empty-function
							await client
								.createDMMessage(target.id, response.body)
								.catch(() => {});
							break;
						}

						await sendActionMessage({
							guildId: config.id,
							body: response.body,
							channelId: action.channel_id,
							referenceId: action.reference_id,
							deleteAfterMs: action.delete_after_ms,
							variables
						});
						break;
					}
				}
			} catch (error) {
				captureError(error, "Could not run an infraction threshold action.", {
					guildId: config.id,
					targetId: target.id,
					action: action.type
				});
			}
		}
	}

	/**
	 * Issues each infraction a threshold's Create Infractions action enables, in the order warn,
	 * mute, kick, ban. Someone who left can only be banned.
	 *
	 * @param data The action, its target, and the threshold it belongs to.
	 */
	private static async _issueThresholdInfractions(data: {
		target: Member | User;
		threshold: ConfiguredThreshold;
		action: Extract<ConfiguredThreshold["actions"][number], { type: "CreateInfractions" }>;
		basis: ThresholdBasis;
		config: GuildConfig;
		automod?: boolean;
	}): Promise<void> {
		const { target, action } = data;
		const isMember = "guildId" in target;

		const infractions = [
			action.warn && {
				action: InfractionAction.Warn,
				entry: action.warn,
				expiresAt: toExpiration(action.warn.duration)
			},
			action.mute && {
				action: InfractionAction.Mute,
				entry: action.mute,
				expiresAt: toExpiration(action.mute.duration)
			},
			action.kick && {
				action: InfractionAction.Kick,
				entry: action.kick,
				expiresAt: null
			},
			action.ban && {
				action: InfractionAction.Ban,
				entry: action.ban,
				expiresAt: toExpiration(action.ban.duration),
				deleteMessageSeconds: action.ban.delete_message_seconds
			}
		];

		for (const infraction of infractions) {
			if (!infraction) continue;
			if (!isMember && infraction.action !== InfractionAction.Ban) continue;

			try {
				await AutomaticInfractions.issueAutomaticInfraction({
					target,
					action: infraction.action,
					reason: infraction.entry.reason,
					expiresAt: infraction.expiresAt,
					deleteMessageSeconds: infraction.deleteMessageSeconds,
					notifyTarget: infraction.entry.notify_target,
					runActions: infraction.entry.run_actions,
					config: data.config,
					actor: { type: AuditActorType.Threshold },
					automod: data.automod,
					thresholdKey: data.threshold.id,
					thresholdBasis: data.basis
				});
			} catch (error) {
				captureError(error, "Could not issue an infraction threshold punishment.", {
					guildId: data.config.id,
					targetId: target.id,
					action: infraction.action
				});
			}
		}
	}

	/**
	 * Compares two simultaneously eligible thresholds.
	 *
	 * Higher counts win. When counts match, the shortest bounded window wins.
	 *
	 * @param candidate The threshold being considered.
	 * @param selected The strongest threshold found so far.
	 * @returns Whether the candidate should replace the selected threshold.
	 */
	private static _isStrongerThreshold(
		candidate: ConfiguredThreshold,
		selected: ConfiguredThreshold
	): boolean {
		if (candidate.count !== selected.count) return candidate.count > selected.count;

		return (candidate.time_window ?? Infinity) < (selected.time_window ?? Infinity);
	}

	/**
	 * Checks whether a non-repeating threshold already ran during its current window.
	 *
	 * @param infraction The infraction that currently qualifies for the threshold.
	 * @param threshold The selected threshold.
	 * @returns Whether the threshold has already run for the member.
	 */
	private static async _wasThresholdRecentlyApplied(
		infraction: Infraction,
		threshold: ConfiguredThreshold
	): Promise<boolean> {
		let query = database
			.selectFrom("ThresholdRun")
			.select("id")
			.where("guild_id", "=", infraction.guild_id)
			.where("target_id", "=", infraction.target_id)
			.where("threshold_id", "=", threshold.id)
			.where("created_at", "<=", infraction.created_at);

		if (threshold.time_window !== undefined)
			query = query.where(
				"created_at",
				">=",
				new Date(infraction.created_at.getTime() - threshold.time_window)
			);

		return (await query.executeTakeFirst()) !== undefined;
	}
}

/**
 * Converts a configured duration to an expiration date.
 *
 * @param duration The configured duration, or null for no expiration.
 * @returns The expiration date, or null when the infraction does not expire.
 */
function toExpiration(duration: string | null): Date | null {
	const durationMs = duration === null ? null : parseDuration(duration);
	return durationMs === null ? null : new Date(Date.now() + durationMs);
}
