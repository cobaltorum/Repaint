import {
	DB,
	DetectionAction,
	DetectionActionType,
	DetectionCase,
	DetectionSubjectType,
	Infraction,
	InfractionAction,
	InfractionFlag
} from "@repaint/database";
import { Kysely } from "kysely";
import { z } from "zod";
import {
	AuditActor,
	AuditEvent,
	BY_REPAINT,
	byModerator,
	decidedBy,
	infractionEvent
} from "@lib/AuditLog.js";
import { ActionOutcome, DetectionActionExecutor, UndoOutcome } from "@lib/detection/ActionQueue.js";
import {
	ThresholdBasis,
	ThresholdBasisSchema,
	countedFlags,
	isStillReached
} from "@lib/infractions/Automatic.js";

/**
 * A channel belonging to another server, or to none. It reads as one Repaint may not use. A signal
 * names the channel its message is in, so before detection reads or deletes anything there, the
 * channel must be the server's own: every server is separate.
 */
export class ForeignChannelError extends Error {
	/**
	 * The status Discord gives a channel Repaint may not use.
	 */
	public readonly status = 403;

	/**
	 * @param guildId The server.
	 * @param channelId The channel.
	 */
	public constructor(guildId: string, channelId: string) {
		super(`Channel ${channelId} doesn't belong to server ${guildId}.`);
	}
}

/**
 * Gets a channel only when it belongs to the server.
 *
 * @param guildId The server.
 * @param channelId The channel.
 * @param find Finds a channel by ID, from the cache or Discord. Its errors are passed on.
 * @returns The channel.
 * @throws ForeignChannelError When it's another server's, or no server's.
 */
export async function findGuildChannel<Channel extends object>(
	guildId: string,
	channelId: string,
	find: (channelId: string) => Promise<Channel>
): Promise<Channel> {
	const channel = await find(channelId);

	if (!("guildId" in channel) || channel.guildId !== guildId)
		throw new ForeignChannelError(guildId, channelId);

	return channel;
}

/**
 * Why a message or member couldn't be acted on when Repaint lacks a permission.
 */
export const MISSING_PERMISSIONS_CODE = "missing_permissions";

/**
 * The longest reason AI Auto Moderation stores with an infraction.
 */
const MAX_REASON_LENGTH = 512;

/**
 * How severe each punishment is, for telling whether a new one goes further.
 */
const SEVERITY: Partial<Record<InfractionAction, number>> = {
	[InfractionAction.Warn]: 1,
	[InfractionAction.Mute]: 2,
	[InfractionAction.Kick]: 3,
	[InfractionAction.Ban]: 4
};

/**
 * The threshold punishments that can be undone. A kick can't be.
 */
const LIFTABLE_PUNISHMENTS: readonly InfractionAction[] = [
	InfractionAction.Warn,
	InfractionAction.Mute,
	InfractionAction.Ban
];

/**
 * A punishment a flow decided, as its action recorded it.
 */
const PunishmentParamsSchema = z.object({
	action: z.enum([
		InfractionAction.Warn,
		InfractionAction.Mute,
		InfractionAction.Kick,
		InfractionAction.Ban
	]),
	duration: z.string().nullable().default(null),
	reason: z.string().nullable().default(null)
});

/**
 * A punishment to issue.
 */
export interface Punishment {
	/** The server. */
	readonly guildId: string;

	/** The member. */
	readonly userId: string;

	/** The punishment. */
	readonly action: z.output<typeof PunishmentParamsSchema>["action"];

	/** How long it lasts, such as `1h`, or null for its default. */
	readonly duration: string | null;

	/** The reason stored with it. */
	readonly reason: string;

	/** Who the audit log says gave it: the flow, or the moderator who approved it. */
	readonly actor: AuditActor;
}

/**
 * How issuing a punishment went. Members who left can still be banned.
 *
 * - `issued`: it was issued.
 * - `immune`: the member's roles make them immune.
 * - `member_left`: the member left, and the punishment needs them in the server.
 * - `already_banned`: someone who left is banned already, so there's nothing of Repaint's to undo.
 */
export type PunishResult =
	| { readonly status: "issued"; readonly infractionId: number }
	| { readonly status: "immune" | "member_left" | "already_banned" };

/**
 * Whether a punishment was lifted, had been replaced or had ended, or can't be lifted.
 */
export type LiftResult = "undone" | "replaced" | "unsupported";

/**
 * What carrying out actions needs from Discord and the rest of the bot.
 */
export interface ActionDiscord {
	/**
	 * Holds back from the deletion log a deletion Repaint is about to make, since the log would hold
	 * the message's content.
	 *
	 * @param guildId The server.
	 * @param channelId The message's channel.
	 * @param messageId The message.
	 * @returns A function to call with whether Repaint deleted it.
	 */
	claimDeletion(
		guildId: string,
		channelId: string,
		messageId: string
	): (isDeleted: boolean) => void;

	/**
	 * Deletes a message.
	 *
	 * @param guildId The server.
	 * @param channelId The message's channel.
	 * @param messageId The message.
	 * @returns A promise that resolves once it's deleted.
	 */
	deleteMessage(guildId: string, channelId: string, messageId: string): Promise<void>;

	/**
	 * Does what the deletion log would have done besides logging: the cache forgets the message.
	 *
	 * @param guildId The server.
	 * @param messageId The message.
	 * @returns A promise that resolves once it's forgotten.
	 */
	markDeleted(guildId: string, messageId: string): Promise<void>;

	/**
	 * Issues a punishment through the same path as AutoMod's.
	 *
	 * @param punishment The punishment.
	 * @returns How it went.
	 */
	punish(punishment: Punishment): Promise<PunishResult>;

	/**
	 * Lifts an infraction's punishment, while it's still the member's latest of its kind.
	 *
	 * @param infraction The infraction.
	 * @param reason Why it's lifted.
	 * @returns Whether it was lifted.
	 */
	lift(infraction: Infraction, reason: string): Promise<LiftResult>;
}

/**
 * What the executor works with.
 */
export interface ExecutorDependencies {
	/** The database. */
	readonly database: Kysely<DB>;

	/** Discord and the rest of the bot. */
	readonly discord: ActionDiscord;

	/**
	 * Reads the clock.
	 *
	 * @returns The current time.
	 */
	now(): Date;

	/**
	 * Gets how long after one punishment a member isn't punished again unless more severely.
	 *
	 * @param guildId The server.
	 * @returns The time in milliseconds. At 0 there's no such guard.
	 */
	cooldownMs(guildId: string): Promise<number>;

	/**
	 * Gets the name a server knows a signal kind by.
	 *
	 * @param guildId The server.
	 * @param kind The kind.
	 * @returns The name.
	 */
	kindLabel(guildId: string, kind: string): Promise<string>;

	/**
	 * Publishes or updates the case's alert, or writes its log entry.
	 *
	 * @param action The notify or log action.
	 * @param detectionCase Its case.
	 * @returns How it went.
	 */
	publish(action: DetectionAction, detectionCase: DetectionCase): Promise<ActionOutcome>;

	/**
	 * Asks Jev one custom signal about a case's messages.
	 *
	 * @param action The question.
	 * @param detectionCase Its case.
	 * @returns How it went.
	 */
	ask(action: DetectionAction, detectionCase: DetectionCase): Promise<ActionOutcome>;

	/**
	 * Records something done in the server's audit log.
	 *
	 * @param event What was done.
	 */
	audit(event: AuditEvent): void;

	/**
	 * Hears of a failure that doesn't change an action's outcome.
	 *
	 * @param error What went wrong.
	 * @param guildId The server.
	 */
	onError(error: unknown, guildId: string): void;
}

/**
 * The parts of a signal an action reads.
 */
interface ActionSignal {
	/** Its kind. */
	readonly kind: string;

	/** What it's about. */
	readonly subject_type: DetectionSubjectType;

	/** Its subject's ID. */
	readonly subject_id: string;

	/** A message subject's channel. */
	readonly channel_id: string | null;
}

/**
 * Carries out AI Auto Moderation's deletions and punishments, and undoes them after a false
 * positive. Discord and the punishment path are passed in, so it runs against fakes in tests.
 * Notifying and logging go to the case's alert, which is passed in too.
 */
export class DetectionExecutor implements DetectionActionExecutor {
	/**
	 * One punishment at a time for each member, so the guard sees the one before it.
	 */
	private readonly _punishing = new Map<string, Promise<unknown>>();

	/**
	 * What the executor works with.
	 */
	private readonly _dependencies: ExecutorDependencies;

	/**
	 * @param dependencies What the executor works with.
	 */
	public constructor(dependencies: ExecutorDependencies) {
		this._dependencies = dependencies;
	}

	/**
	 * Runs an action.
	 *
	 * @param action The action.
	 * @param detectionCase Its case.
	 * @returns How it went.
	 */
	public execute(action: DetectionAction, detectionCase: DetectionCase): Promise<ActionOutcome> {
		switch (action.type) {
			case DetectionActionType.DeleteContent:
				return this._delete(action, detectionCase);

			case DetectionActionType.Infraction:
				return this._punishInTurn(action, detectionCase);

			case DetectionActionType.Notify:
			case DetectionActionType.Log:
				return this._dependencies.publish(action, detectionCase);

			case DetectionActionType.AskJev:
				return this._dependencies.ask(action, detectionCase);

			default:
				return Promise.resolve(skipped("unsupported_action"));
		}
	}

	/**
	 * Undoes a punishment after its case was marked as a false positive, along with any threshold
	 * punishment it caused.
	 *
	 * @param action The action.
	 * @returns Whether it was undone.
	 */
	public async undo(action: DetectionAction): Promise<UndoOutcome> {
		if (action.type !== DetectionActionType.Infraction || !action.infraction_id)
			return { status: "skipped" };

		const infraction = await this._findInfraction(action.guild_id, action.infraction_id);

		// A moderator already removed it.
		if (!infraction) return { status: "skipped" };

		try {
			const lifted = await this._dependencies.discord.lift(
				infraction,
				"AI Auto Moderation: marked as a false positive."
			);

			// Removed whether or not there was anything left to lift, so it stops counting.
			await this._removeInfraction(infraction);
			await this._undoThresholds(infraction);

			this._dependencies.audit({
				...infractionEvent(
					infraction,
					action.undo_requested_by
						? byModerator(action.undo_requested_by)
						: BY_REPAINT
				),
				action: "punishment_undone",
				until: null,
				note:
					lifted === "undone"
						? "The punishment was lifted"
						: "Its record was removed"
			});

			return { status: lifted === "undone" ? "undone" : "skipped" };
		} catch (error) {
			if (!isForbidden(error)) throw error;

			return { status: "failed", errorCode: MISSING_PERMISSIONS_CODE };
		}
	}

	/**
	 * Deletes the messages behind the signals that justify an action, and no others.
	 *
	 * @param action The action.
	 * @param detectionCase Its case.
	 * @returns How it went.
	 */
	private async _delete(
		action: DetectionAction,
		detectionCase: DetectionCase
	): Promise<ActionOutcome> {
		const messages = new Map<string, string>();

		for (const signal of await this._signals(action))
			if (signal.subject_type === DetectionSubjectType.Message && signal.channel_id)
				messages.set(signal.subject_id, signal.channel_id);

		if (!messages.size) return skipped("nothing_to_delete");

		const { discord } = this._dependencies;
		const deletedIn = new Set<string>();
		let deleted = 0;
		let isForbiddenSomewhere = false;
		let isForeignSomewhere = false;

		for (const [messageId, channelId] of messages) {
			const finish = discord.claimDeletion(action.guild_id, channelId, messageId);

			try {
				await discord.deleteMessage(action.guild_id, channelId, messageId);
			} catch (error) {
				// Whoever else deleted it, their deletion is logged as usual.
				finish(false);

				if (hasStatus(error, 404)) continue;

				// A bad signal rather than anything the server could fix.
				if (error instanceof ForeignChannelError) {
					isForeignSomewhere = true;
					continue;
				}

				if (!isForbidden(error)) throw error;

				isForbiddenSomewhere = true;
				continue;
			}

			finish(true);
			deleted += 1;
			deletedIn.add(channelId);
			await discord
				.markDeleted(action.guild_id, messageId)
				.catch((error: unknown) => this._dependencies.onError(error, action.guild_id));
		}

		if (deleted)
			this._dependencies.audit({
				guildId: action.guild_id,
				action: "message_deleted",
				actor: decidedBy(action, detectionCase),
				targetId: detectionCase.member_id,
				channelId: deletedIn.size === 1 ? [...deletedIn][0] : null,
				reference: { type: "case", id: detectionCase.id },
				count: deleted
			});

		if (isForbiddenSomewhere) return failed(MISSING_PERMISSIONS_CODE);

		return isForeignSomewhere ? failed("foreign_channel") : { ok: true };
	}

	/**
	 * Runs a punishment after any other for the same member has finished.
	 *
	 * @param action The action.
	 * @param detectionCase Its case.
	 * @returns How it went.
	 */
	private async _punishInTurn(
		action: DetectionAction,
		detectionCase: DetectionCase
	): Promise<ActionOutcome> {
		const memberId = detectionCase.member_id;

		if (!memberId) return skipped("no_member");

		const key = `${action.guild_id}:${memberId}`;
		const turn = (this._punishing.get(key) ?? Promise.resolve())
			.catch(() => undefined)
			.then(() => this._punish(action, detectionCase, memberId));

		this._punishing.set(key, turn);

		try {
			return await turn;
		} finally {
			if (this._punishing.get(key) === turn) this._punishing.delete(key);
		}
	}

	/**
	 * Issues a punishment, unless the member was just punished as severely.
	 *
	 * @param action The action.
	 * @param detectionCase Its case.
	 * @param memberId The member.
	 * @returns How it went.
	 */
	private async _punish(
		action: DetectionAction,
		detectionCase: DetectionCase,
		memberId: string
	): Promise<ActionOutcome> {
		const params = PunishmentParamsSchema.safeParse(action.params);

		if (!params.success) return failed("invalid_punishment");

		if (await this._isRecentlyPunished(action.guild_id, memberId, params.data.action))
			return skipped("recently_punished");

		try {
			const result = await this._dependencies.discord.punish({
				guildId: action.guild_id,
				userId: memberId,
				action: params.data.action,
				duration: params.data.duration,
				reason: params.data.reason ?? (await this._reason(action, detectionCase)),
				actor: decidedBy(action, detectionCase)
			});

			return result.status === "issued"
				? { ok: true, infractionId: result.infractionId }
				: skipped(result.status);
		} catch (error) {
			if (!isForbidden(error)) throw error;

			return failed(MISSING_PERMISSIONS_CODE);
		}
	}

	/**
	 * Checks whether Repaint punished the member so recently that a punishment going no further
	 * should be left out.
	 *
	 * @param guildId The server.
	 * @param memberId The member.
	 * @param punishment The new punishment.
	 * @returns Whether to leave it out.
	 */
	private async _isRecentlyPunished(
		guildId: string,
		memberId: string,
		punishment: InfractionAction
	): Promise<boolean> {
		const cooldown = await this._dependencies.cooldownMs(guildId);

		if (cooldown <= 0) return false;

		const recent = await this._dependencies.database
			.selectFrom("Infraction")
			.select("action")
			.where("guild_id", "=", guildId)
			.where("target_id", "=", memberId)
			.where("flag", "=", InfractionFlag.Automatic)
			.where("created_at", ">", new Date(this._dependencies.now().getTime() - cooldown))
			.execute();

		return recent.some(
			infraction => (SEVERITY[infraction.action] ?? 0) >= (SEVERITY[punishment] ?? 0)
		);
	}

	/**
	 * Builds the default reason, which names the kinds of signal and nothing a member wrote.
	 *
	 * @param action The action.
	 * @param detectionCase Its case.
	 * @returns The reason.
	 */
	private async _reason(action: DetectionAction, detectionCase: DetectionCase): Promise<string> {
		const kinds = [...new Set((await this._signals(action)).map(signal => signal.kind))];
		const labels = await Promise.all(
			kinds.map(kind => this._dependencies.kindLabel(action.guild_id, kind))
		);
		const reason = `AI Auto Moderation: ${labels.join(", ") || detectionCase.flow_name}.`;

		return reason.length > MAX_REASON_LENGTH
			? `${reason.slice(0, MAX_REASON_LENGTH - 1)}…`
			: reason;
	}

	/**
	 * Reads the signals an action names.
	 *
	 * @param action The action.
	 * @returns Its signals.
	 */
	private async _signals(action: DetectionAction): Promise<ActionSignal[]> {
		if (!action.signal_ids.length) return [];

		return this._dependencies.database
			.selectFrom("DetectionSignal")
			.select(["kind", "subject_type", "subject_id", "channel_id"])
			.where("guild_id", "=", action.guild_id)
			.where("id", "in", action.signal_ids)
			.orderBy("id")
			.execute();
	}

	/**
	 * Undoes each threshold punishment that counted a removed infraction, once what's left no
	 * longer reaches its threshold. A threshold punishment never triggered another.
	 *
	 * @param removed The removed infraction.
	 * @returns A promise that resolves once every such punishment is handled.
	 */
	private async _undoThresholds(removed: Infraction): Promise<void> {
		const punishments = await this._dependencies.database
			.selectFrom("Infraction")
			.selectAll()
			.where("guild_id", "=", removed.guild_id)
			.where("target_id", "=", removed.target_id)
			.where("threshold_basis", "is not", null)
			.execute();

		for (const punishment of punishments) {
			const basis = ThresholdBasisSchema.safeParse(punishment.threshold_basis);

			if (!basis.success || !basis.data.counted.includes(removed.id)) continue;
			if (!LIFTABLE_PUNISHMENTS.includes(punishment.action)) continue;
			if (await this._isStillReached(punishment, basis.data)) continue;

			const lifted = await this._dependencies.discord.lift(
				punishment,
				"AI Auto Moderation: what this punishment counted was a false positive."
			);

			// A mute or ban a moderator has since replaced is theirs now, record and all. One
			// that just ended is removed, so its threshold can be reached again.
			if (lifted !== "undone" && (await this._wasPunishedAgain(punishment))) continue;

			await this._removeInfraction(punishment);
		}
	}

	/**
	 * Checks whether the infractions left still reach a threshold punishment's threshold.
	 *
	 * @param punishment The threshold's punishment.
	 * @param basis What the threshold counted.
	 * @returns Whether it's still reached.
	 */
	private async _isStillReached(
		punishment: Infraction,
		basis: ThresholdBasis
	): Promise<boolean> {
		const flags = countedFlags(basis.type);
		const remaining = await this._dependencies.database
			.selectFrom("Infraction")
			.select("created_at")
			.where("guild_id", "=", punishment.guild_id)
			.where("target_id", "=", punishment.target_id)
			.where("action", "=", basis.action)
			.where("id", "!=", punishment.id)
			.where("created_at", ">=", new Date(basis.since))
			.where(eb =>
				eb.or(
					flags.map(flag =>
						flag === null ? eb("flag", "is", null) : eb("flag", "=", flag)
					)
				)
			)
			.execute();

		return isStillReached(
			basis,
			remaining.map(infraction => infraction.created_at)
		);
	}

	/**
	 * Checks whether a later punishment, or lifting, of the same kind was recorded.
	 *
	 * @param infraction The punishment.
	 * @returns Whether one was.
	 */
	private async _wasPunishedAgain(infraction: Infraction): Promise<boolean> {
		const lifting =
			infraction.action === InfractionAction.Ban
				? InfractionAction.Unban
				: InfractionAction.Unmute;
		const later = await this._dependencies.database
			.selectFrom("Infraction")
			.select("id")
			.where("guild_id", "=", infraction.guild_id)
			.where("target_id", "=", infraction.target_id)
			.where("action", "in", [infraction.action, lifting])
			.where("created_at", ">", infraction.created_at)
			.executeTakeFirst();

		return later !== undefined;
	}

	/**
	 * Reads one of a server's infractions.
	 *
	 * @param guildId The server.
	 * @param id The infraction.
	 * @returns The infraction, if it still exists.
	 */
	private _findInfraction(guildId: string, id: number): Promise<Infraction | undefined> {
		return this._dependencies.database
			.selectFrom("Infraction")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("id", "=", id)
			.executeTakeFirst();
	}

	/**
	 * Removes an infraction the way deleting one does, with its scheduled removal.
	 *
	 * @param infraction The infraction.
	 * @returns A promise that resolves once it's removed.
	 */
	private async _removeInfraction(infraction: Infraction): Promise<void> {
		await this._dependencies.database.transaction().execute(async transaction => {
			await transaction
				.deleteFrom("InfractionRemovalJob")
				.where("guild_id", "=", infraction.guild_id)
				.where("infraction_id", "=", infraction.id)
				.execute();
			await transaction
				.deleteFrom("Infraction")
				.where("guild_id", "=", infraction.guild_id)
				.where("id", "=", infraction.id)
				.execute();
		});
	}
}

/**
 * Builds a failed outcome.
 *
 * @param errorCode Why it failed.
 * @returns The outcome.
 */
function failed(errorCode: string): ActionOutcome {
	return { ok: false, errorCode };
}

/**
 * Builds the outcome of an action left undone on purpose.
 *
 * @param errorCode Why.
 * @returns The outcome.
 */
function skipped(errorCode: string): ActionOutcome {
	return { ok: false, errorCode, isSkipped: true };
}

/**
 * Checks whether Discord refused a request for a missing permission.
 *
 * @param error What was thrown.
 * @returns Whether it did.
 */
function isForbidden(error: unknown): boolean {
	return hasStatus(error, 403);
}

/**
 * Checks an error's HTTP status.
 *
 * @param error What was thrown.
 * @param status The status.
 * @returns Whether it has that status.
 */
function hasStatus(error: unknown, status: number): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"status" in error &&
		error.status === status
	);
}
