import { ReviewVerdict, isReviewable, isEnforcement, isReversible } from "@repaint/config";
import {
	DetectionActorType,
	DetectionCase,
	DetectionCaseEventType,
	DetectionSubjectType,
	InfractionAction,
	DB,
	DetectionAction,
	DetectionActionStatus,
	DetectionActionType,
	MessageDeletionSource
} from "@repaint/database";
import { DashboardConfirmKind } from "@repaint/dashboard-contracts";
import { Kysely } from "kysely";
import { AuditEvent, byModerator } from "@lib/AuditLog.js";
import {
	writeEvent,
	Confirmation,
	actionName,
	confirmBlocker,
	readCaseCover,
	Actor,
	MESSAGES_DELETED_CODE,
	OUTSIDE_DELETION,
	readDeletedIds
} from "@lib/detection/Cases.js";
import { ReviewResult, CaseDetail } from "@lib/detection/DetectionStore.js";
import { runForGuild } from "@lib/detection/Transaction.js";
import { DetectionDependencies } from "@lib/detection/Types.js";
import { ActionDiscord } from "@lib/detection/Executor.js";
import { readShownText } from "@lib/Dashboard.js";
import { CaseContentRules, answerCaseContent } from "@lib/detection/CaseBrowser.js";

/**
 * What a moderator typed to flag: a member, or one of their messages.
 */
export type FlagTarget =
	| { readonly type: "member"; readonly userId: string }
	| {
			readonly type: "message";
			readonly guildId: string;
			readonly channelId: string;
			readonly messageId: string;
	  };

/**
 * A link to a Discord message, with or without angle brackets.
 */
const MESSAGE_LINK =
	/^<?https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d{17,20})\/(\d{17,20})\/(\d{17,20})>?$/;

/**
 * A member's ID, or a mention of them.
 */
const MEMBER = /^(?:<@!?)?(\d{17,20})>?$/;

/**
 * Reads what a moderator typed to flag.
 *
 * @param typed A member's ID or mention, or a message's link.
 * @returns What it names, or null when it's neither.
 */
export function readFlagTarget(typed: string): FlagTarget | null {
	const text = typed.trim();
	const member = MEMBER.exec(text);

	if (member?.[1]) return { type: "member", userId: member[1] };

	const [, guildId, channelId, messageId] = MESSAGE_LINK.exec(text) ?? [];

	return guildId && channelId && messageId
		? { type: "message", guildId, channelId, messageId }
		: null;
}

/**
 * The punishments a moderator can give from an alert.
 */
export const ALERT_PUNISHMENTS: readonly InfractionAction[] = [
	InfractionAction.Warn,
	InfractionAction.Mute,
	InfractionAction.Kick,
	InfractionAction.Ban
];

/**
 * Where a moderator acted from: a case's alert in Discord, or the dashboard.
 */
export type ReviewSurface = "alert" | "dashboard";

/**
 * What reviewing works with.
 */
export interface ReviewDependencies<Reviewer extends { readonly id: string }> {
	/** The database, clock, and signal kinds. */
	readonly detection: DetectionDependencies;

	/** Deleting messages. */
	readonly discord: Pick<ActionDiscord, "claimDeletion" | "deleteMessage" | "markDeleted">;

	/**
	 * Checks whether a member may review cases: server admins, and the server's reviewer roles.
	 *
	 * @param guildId The server.
	 * @param reviewer The member.
	 * @returns Whether they may.
	 */
	canReview(guildId: string, reviewer: Reviewer): Promise<boolean>;

	/**
	 * Applies a verdict, as the server's settings have it.
	 *
	 * @param guildId The server.
	 * @param data The case, verdict, and moderator, and how confirming is applied where what the
	 * moderator was shown is known.
	 * @returns What happened.
	 */
	review(
		guildId: string,
		data: {
			caseId: number;
			verdict: ReviewVerdict;
			moderatorId: string;
			confirmation?: Confirmation;
		}
	): Promise<ReviewResult>;

	/**
	 * Runs what a change left waiting, and brings the case's alert up to date.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @returns A promise that resolves once it's settled.
	 */
	settle(guildId: string, caseId: number): Promise<void>;

	/**
	 * Checks whether the member and Repaint may both delete messages in a channel.
	 *
	 * @param guildId The server.
	 * @param reviewer The member.
	 * @param channelId The channel.
	 * @returns Whether they may.
	 */
	canDeleteIn(guildId: string, reviewer: Reviewer, channelId: string): Promise<boolean>;

	/**
	 * Checks whether the member may give a punishment from where they are: its command has to be
	 * on, and from an alert they need to be able to use it, or from the dashboard, where no command
	 * runs, to hold its Discord permission.
	 *
	 * @param guildId The server.
	 * @param reviewer The member.
	 * @param action The punishment.
	 * @param surface Where they're acting from.
	 * @returns Whether they may.
	 */
	canPunish(
		guildId: string,
		reviewer: Reviewer,
		action: InfractionAction,
		surface: ReviewSurface
	): Promise<boolean>;

	/**
	 * Records something done in the server's audit log.
	 *
	 * @param event What was done.
	 */
	audit(event: AuditEvent): void;

	/**
	 * Hears of an unexpected failure.
	 *
	 * @param error What went wrong.
	 * @param guildId The server.
	 */
	onError(error: unknown, guildId: string): void;
}

/**
 * Why something a moderator asked for wasn't done.
 */
export type Refusal = "not_reviewer" | "not_found" | "closed" | "changed";

/**
 * Who deleted a message, as far as Repaint can tell.
 */
export interface OutsideDeletion {
	/** How it was deleted. */
	readonly source: MessageDeletionSource;

	/** The member or bot who deleted it, when known. */
	readonly actorId: string | null;
}

/**
 * How a verdict went.
 */
export type VerdictOutcome =
	| { readonly status: "refused"; readonly reason: Refusal }
	| { readonly status: "reviewed"; readonly case: DetectionCase };

/**
 * How deleting a case's messages went.
 */
export type DeletionOutcome =
	| { readonly status: "refused"; readonly reason: Refusal | "nothing_to_delete" }
	| {
			readonly status: "done";

			/** Messages Repaint deleted. */
			readonly deleted: number;

			/** Messages someone else had already deleted. */
			readonly gone: number;

			/** Messages in channels where the member or Repaint may not delete. */
			readonly notAllowed: number;

			/** Messages Discord wouldn't delete for another reason. */
			readonly failed: number;
	  };

/**
 * Whether a moderator may punish a case's member.
 */
export type PunishCheck =
	| { readonly status: "refused"; readonly reason: Refusal | "no_member" | "not_allowed" }
	| { readonly status: "allowed"; readonly memberId: string; readonly case: DetectionCase };

/**
 * Carries out what moderators ask for from a case's alert. Who may do it is checked when they
 * click, not when the alert was posted. Discord and the server's settings are passed in, so it
 * runs against fakes in tests. Punishing goes through the moderator's own commands, which the
 * caller runs; this only checks it first and records it after.
 */
export class DetectionReview<Reviewer extends { readonly id: string }> {
	/**
	 * What reviewing works with.
	 */
	private readonly _dependencies: ReviewDependencies<Reviewer>;

	/**
	 * @param dependencies What reviewing works with.
	 */
	public constructor(dependencies: ReviewDependencies<Reviewer>) {
		this._dependencies = dependencies;
	}

	/**
	 * Confirms a case, or marks it a false positive.
	 *
	 * @param guildId The server.
	 * @param reviewer The member.
	 * @param caseId The case.
	 * @param verdict The verdict.
	 * @param confirmation How confirming is applied, where what the moderator was shown is known.
	 * Without it, as from an alert, whatever isn't withheld counts as shown.
	 * @returns How it went.
	 */
	public async verdict(
		guildId: string,
		reviewer: Reviewer,
		caseId: number,
		verdict: ReviewVerdict,
		confirmation?: Confirmation
	): Promise<VerdictOutcome> {
		if (!(await this._dependencies.canReview(guildId, reviewer)))
			return { status: "refused", reason: "not_reviewer" };

		const result = await this._dependencies.review(guildId, {
			caseId,
			verdict,
			moderatorId: reviewer.id,
			confirmation
		});

		if (result.status === "not_found" || result.status === "changed")
			return { status: "refused", reason: result.status };

		if (result.status === "reviewed")
			this._dependencies.audit({
				guildId,
				action: verdict === "confirm" ? "case_confirmed" : "case_dismissed",
				actor: byModerator(reviewer.id),
				targetId: result.case.member_id,
				reference: { type: "case", id: caseId }
			});

		// Even a case someone else closed first may have an alert that fell behind.
		await this._settle(guildId, caseId);

		return result.status === "reviewed"
			? { status: "reviewed", case: result.case }
			: { status: "refused", reason: "closed" };
	}

	/**
	 * Deletes every flagged message of a case, shown on its alert or not, where the member and
	 * Repaint may delete. The case stays as it is.
	 *
	 * @param guildId The server.
	 * @param reviewer The member.
	 * @param caseId The case.
	 * @param surface Where they're acting from.
	 * @returns How it went.
	 */
	public async deleteMessages(
		guildId: string,
		reviewer: Reviewer,
		caseId: number,
		surface: ReviewSurface = "alert"
	): Promise<DeletionOutcome> {
		const found = await this._find(guildId, reviewer, caseId);

		if (typeof found === "string") return { status: "refused", reason: found };

		const messages = await this._flaggedMessages(guildId, caseId);

		if (!messages.size) return { status: "refused", reason: "nothing_to_delete" };

		const { discord } = this._dependencies;
		const deletedIds: string[] = [];
		let gone = 0;
		let notAllowed = 0;
		let failed = 0;

		for (const [messageId, channelId] of messages) {
			if (!(await this._dependencies.canDeleteIn(guildId, reviewer, channelId))) {
				notAllowed++;
				continue;
			}

			const finish = discord.claimDeletion(guildId, channelId, messageId);

			try {
				await discord.deleteMessage(guildId, channelId, messageId);
			} catch (error) {
				finish(false);

				const status = statusOf(error);

				if (status === 404) {
					gone++;
					deletedIds.push(messageId);
				} else if (status === 403) notAllowed++;
				else {
					failed++;
					this._dependencies.onError(error, guildId);
				}

				continue;
			}

			finish(true);
			deletedIds.push(messageId);
			await discord
				.markDeleted(guildId, messageId)
				.catch((error: unknown) => this._dependencies.onError(error, guildId));
		}

		if (deletedIds.length)
			this._dependencies.audit({
				guildId,
				action: "message_deleted",
				actor: byModerator(reviewer.id),
				reference: { type: "case", id: caseId },
				count: deletedIds.length
			});

		await this._record(guildId, caseId, moderator(reviewer.id), {
			action: "delete",
			through: surface,
			message_ids: deletedIds,
			not_allowed: notAllowed,
			failed
		});
		await this._settle(guildId, caseId);

		return { status: "done", deleted: deletedIds.length - gone, gone, notAllowed, failed };
	}

	/**
	 * Checks whether a moderator may punish a case's member, before asking how.
	 *
	 * @param guildId The server.
	 * @param reviewer The member.
	 * @param caseId The case.
	 * @param action The punishment.
	 * @param surface Where they're acting from.
	 * @returns Whether they may.
	 */
	public async checkPunishment(
		guildId: string,
		reviewer: Reviewer,
		caseId: number,
		action: InfractionAction,
		surface: ReviewSurface = "alert"
	): Promise<PunishCheck> {
		const found = await this._find(guildId, reviewer, caseId);

		if (typeof found === "string") return { status: "refused", reason: found };
		if (!found.member_id) return { status: "refused", reason: "no_member" };
		if (
			!ALERT_PUNISHMENTS.includes(action) ||
			!(await this._dependencies.canPunish(guildId, reviewer, action, surface))
		)
			return { status: "refused", reason: "not_allowed" };

		return { status: "allowed", memberId: found.member_id, case: found };
	}

	/**
	 * Records a punishment a moderator gave from a case. It's the moderator's own, so marking the
	 * case a false positive never undoes it.
	 *
	 * @param guildId The server.
	 * @param moderatorId The moderator.
	 * @param caseId The case.
	 * @param action The punishment.
	 * @param surface Where they acted from.
	 * @returns A promise that resolves once it's recorded.
	 */
	public async recordPunishment(
		guildId: string,
		moderatorId: string,
		caseId: number,
		action: InfractionAction,
		surface: ReviewSurface = "alert"
	): Promise<void> {
		await this._record(guildId, caseId, moderator(moderatorId), {
			action: "punish",
			through: surface,
			punishment: action
		});
		await this._settle(guildId, caseId);
	}

	/**
	 * Lists a case's flagged messages.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @returns Each message's channel, by message.
	 */
	private async _flaggedMessages(guildId: string, caseId: number): Promise<Map<string, string>> {
		const rows = await this._dependencies.detection.database
			.selectFrom("DetectionCaseSignal as link")
			.innerJoin("DetectionSignal as signal", join =>
				join
					.onRef("signal.guild_id", "=", "link.guild_id")
					.onRef("signal.id", "=", "link.signal_id")
			)
			.select(["signal.subject_id", "signal.channel_id"])
			.where("link.guild_id", "=", guildId)
			.where("link.case_id", "=", caseId)
			.where("signal.subject_type", "=", DetectionSubjectType.Message)
			.execute();
		const messages = new Map<string, string>();

		for (const row of rows) if (row.channel_id) messages.set(row.subject_id, row.channel_id);

		return messages;
	}

	/**
	 * Finds a case a moderator may still act on.
	 *
	 * @param guildId The server.
	 * @param reviewer The member.
	 * @param caseId The case.
	 * @returns The case, or why it can't be acted on.
	 */
	private async _find(
		guildId: string,
		reviewer: Reviewer,
		caseId: number
	): Promise<DetectionCase | Refusal> {
		if (!(await this._dependencies.canReview(guildId, reviewer))) return "not_reviewer";

		const found = await this._dependencies.detection.database
			.selectFrom("DetectionCase")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("id", "=", caseId)
			.executeTakeFirst();

		if (!found) return "not_found";

		return isReviewable(found.status) ? found : "closed";
	}

	/**
	 * Records flagged messages of open cases that were deleted in Discord, not through Repaint, and
	 * brings their alerts up to date.
	 *
	 * @param guildId The server.
	 * @param channelId The channel the messages were in.
	 * @param messageIds The deleted messages.
	 * @param attribute Works out who deleted a message, from its author when known.
	 * @returns A promise that resolves once they're recorded.
	 */
	public async recordOutsideDeletions(
		guildId: string,
		channelId: string,
		messageIds: readonly string[],
		attribute: (messageId: string, authorId: string | null) => Promise<OutsideDeletion>
	): Promise<void> {
		if (!messageIds.length) return;

		const rows = await this._dependencies.detection.database
			.selectFrom("DetectionCaseSignal as link")
			.innerJoin("DetectionSignal as signal", join =>
				join
					.onRef("signal.guild_id", "=", "link.guild_id")
					.onRef("signal.id", "=", "link.signal_id")
			)
			.innerJoin("DetectionCase as case", join =>
				join.onRef("case.guild_id", "=", "link.guild_id").onRef("case.id", "=", "link.case_id")
			)
			.select(["link.case_id", "case.status", "signal.subject_id", "signal.member_id"])
			.where("link.guild_id", "=", guildId)
			.where("signal.subject_type", "=", DetectionSubjectType.Message)
			.where("signal.channel_id", "=", channelId)
			.where("signal.subject_id", "in", messageIds)
			.execute();
		const attributions = new Map<string, Promise<OutsideDeletion>>();
		// Each case's deletions, grouped by who made them.
		const byCase = new Map<number, Map<string, { by: OutsideDeletion; ids: Set<string> }>>();

		for (const row of rows) {
			if (!isReviewable(row.status)) continue;

			let attribution = attributions.get(row.subject_id);

			if (!attribution) {
				attribution = attribute(row.subject_id, row.member_id);
				attributions.set(row.subject_id, attribution);
			}

			const by = await attribution;
			const key = `${by.source}:${by.actorId ?? ""}`;
			const deletions = byCase.get(row.case_id) ?? new Map();
			const group = deletions.get(key) ?? { by, ids: new Set<string>() };

			group.ids.add(row.subject_id);
			deletions.set(key, group);
			byCase.set(row.case_id, deletions);
		}

		for (const [caseId, deletions] of byCase) {
			for (const { by, ids } of deletions.values())
				await this._record(
					guildId,
					caseId,
					by.actorId && by.source !== MessageDeletionSource.Bot
						? moderator(by.actorId)
						: { type: DetectionActorType.System, id: null },
					{
						action: OUTSIDE_DELETION,
						message_ids: [...ids],
						source: by.source,
						deleted_by: by.actorId
					}
				);

			await this._settle(guildId, caseId);
		}
	}

	/**
	 * Records what a moderator, or someone deleting a flagged message, did in the case's history.
	 * Once every flagged message is gone, the flow's own deletion waiting for review is dropped as
	 * already done.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @param actor Who did it.
	 * @param data What they did.
	 * @returns A promise that resolves once it's recorded.
	 */
	private async _record(
		guildId: string,
		caseId: number,
		actor: Actor,
		data: Record<string, unknown>
	): Promise<void> {
		await runForGuild(this._dependencies.detection, guildId, async transaction => {
			const row = await transaction.trx
				.selectFrom("DetectionCase")
				.selectAll()
				.where("guild_id", "=", guildId)
				.where("id", "=", caseId)
				.executeTakeFirst();

			// Cleanup may have removed it meanwhile.
			if (!row) return;

			await writeEvent(
				transaction,
				row,
				DetectionCaseEventType.ModeratorAction,
				actor,
				data
			);

			if (readDeletedIds(data).length) {
				const flagged = await transaction.trx
					.selectFrom("DetectionCaseSignal as link")
					.innerJoin("DetectionSignal as signal", join =>
						join
							.onRef("signal.guild_id", "=", "link.guild_id")
							.onRef("signal.id", "=", "link.signal_id")
					)
					.select("signal.subject_id")
					.where("link.guild_id", "=", guildId)
					.where("link.case_id", "=", caseId)
					.where("signal.subject_type", "=", DetectionSubjectType.Message)
					.execute();
				const events = await transaction.trx
					.selectFrom("DetectionCaseEvent")
					.select("data")
					.where("guild_id", "=", guildId)
					.where("case_id", "=", caseId)
					.where("type", "=", DetectionCaseEventType.ModeratorAction)
					.execute();
				const deleted = new Set(events.flatMap(event => readDeletedIds(event.data)));

				if (flagged.every(signal => deleted.has(signal.subject_id)))
					await transaction.trx
						.updateTable("DetectionAction")
						.set({
							status: DetectionActionStatus.Cancelled,
							error_code: MESSAGES_DELETED_CODE
						})
						.where("guild_id", "=", guildId)
						.where("case_id", "=", caseId)
						.where("status", "=", DetectionActionStatus.Proposed)
						.where("type", "=", DetectionActionType.DeleteContent)
						.execute();
			}
			await transaction.trx
				.updateTable("DetectionCase")
				.set({ updated_at: transaction.now })
				.where("guild_id", "=", guildId)
				.where("id", "=", caseId)
				.execute();
		});
	}

	/**
	 * Settles a case after a moderator acted on it. What was asked is already done, so a failure to
	 * follow up is only reported.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @returns A promise that resolves once it's settled or the failure reported.
	 */
	private async _settle(guildId: string, caseId: number): Promise<void> {
		await this._dependencies
			.settle(guildId, caseId)
			.catch((error: unknown) => this._dependencies.onError(error, guildId));
	}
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
 * Why something asked for from an alert was refused.
 */
type RefusalReason = Extract<
	DeletionOutcome | PunishCheck | VerdictOutcome,
	{ status: "refused" }
>["reason"];

/**
 * What a moderator is told when something is refused.
 */
const REFUSALS: Record<RefusalReason, string> = {
	not_reviewer: "Only server admins and AI Auto Moderation's reviewer roles can review cases.",
	not_found: "This case no longer exists.",
	closed: "This case was already reviewed.",
	changed: "Something you haven't been shown joined this case. Check it again.",
	nothing_to_delete: "This case has no flagged messages to delete.",
	no_member: "This case has no member to punish.",
	not_allowed:
		"You can't give that punishment: its command is turned off, or you can't use it or lack its permission."
};

/**
 * What a moderator is told after using an alert.
 */
export interface Reply {
	/** Whether it answers something done, rather than refused. */
	readonly isDone: boolean;

	/** What happened, or why it didn't. */
	readonly text: string;
}

/**
 * Describes a refusal.
 *
 * @param reason Why it was refused.
 * @returns The reply.
 */
export function describeRefusal(reason: RefusalReason): Reply {
	return { isDone: false, text: REFUSALS[reason] };
}

/**
 * Describes how a verdict went.
 *
 * @param outcome How it went.
 * @param verdict The verdict.
 * @returns The reply.
 */
export function describeVerdict(outcome: VerdictOutcome, verdict: ReviewVerdict): Reply {
	if (outcome.status === "refused") return describeRefusal(outcome.reason);

	return {
		isDone: true,
		text:
			verdict === "confirm"
				? "The case is confirmed. Its alert shows what ran."
				: "Marked as a false positive. What AI Auto Moderation did is being undone where it can be."
	};
}

/**
 * Describes how deleting a case's messages went.
 *
 * @param outcome How it went.
 * @returns The reply.
 */
export function describeDeletion(outcome: DeletionOutcome): Reply {
	if (outcome.status === "refused") return describeRefusal(outcome.reason);

	const { deleted, gone, notAllowed, failed } = outcome;
	const lines: string[] = [];

	if (deleted) lines.push(`Deleted ${count(deleted)}.`);
	if (gone) lines.push(`${count(gone)} had already been deleted.`);

	if (notAllowed)
		lines.push(
			`${count(notAllowed)} left where you or Repaint can't manage messages, or can't see the channel.`
		);
	if (failed) lines.push(`${count(failed)} couldn't be deleted. Try again.`);

	return { isDone: !notAllowed && !failed, text: lines.join("\n") };
}

/**
 * Counts messages in words.
 *
 * @param messages How many.
 * @returns Such as "1 message" or "3 messages".
 */
function count(messages: number): string {
	return `${messages} ${messages === 1 ? "message" : "messages"}`;
}

/**
 * Why confirming would run only a case's deletions.
 */
type DeletionsOnlyReason = "unconfirmed" | "unseen" | "withheld" | "removed" | "no_access";

/**
 * What confirming a case from the dashboard would be, for one viewer.
 */
export type DashboardConfirmation =
	| { readonly kind: "discord_only" }
	| { readonly kind: "deletions_only"; readonly why: DeletionsOnlyReason }
	| { readonly kind: "full"; readonly shown: ReadonlySet<number> };

/**
 * One viewer looking at one case.
 */
export interface CaseViewer {
	/** The server. */
	readonly guildId: string;

	/** The case. */
	readonly caseId: number;

	/** The viewer. */
	readonly viewerId: string;
}

/**
 * Reads a case with its content, and the rules for the viewer, or null when there's no such case.
 */
export type ReadViewedCase = () => Promise<{
	detail: CaseDetail;
	rules: CaseContentRules;
} | null>;

/**
 * What each verdict would do to a case's actions, in the words its alert uses.
 */
export interface VerdictPlan {
	/** The proposed actions confirming would run. */
	readonly runs: readonly string[];

	/** The proposed actions confirming would drop. */
	readonly dropped: readonly string[];

	/** The completed actions a false positive would undo. */
	readonly undoes: readonly string[];

	/** The waiting actions a false positive would drop. */
	readonly cancels: readonly string[];
}

/**
 * Why confirming would run only the deletions, as the viewer is told before they choose.
 */
const DELETIONS_ONLY_TEXT: Record<DeletionsOnlyReason, string> = {
	unconfirmed:
		"You haven't confirmed your age, so you haven't been shown this case's text. Confirming runs only its proposed deletions.",
	unseen: "You haven't been shown all of this case's text in the last 30 minutes. To confirm all of it, select Show flagged text first. Confirming now runs only its proposed deletions.",
	withheld:
		"Part of this case is shown to nobody, so confirming runs only its proposed deletions.",
	removed: "Some of this case's text is no longer kept, so confirming runs only its proposed deletions.",
	no_access:
		"You can't read where some of it was posted, so confirming runs only its proposed deletions."
};

/**
 * What a viewer is told when a case with images can't be confirmed here.
 */
const DISCORD_ONLY_TEXT =
	"This case has images, which the dashboard doesn't show. Confirm it from its alert in Discord.";

/**
 * Decides what confirming a case would be for a viewer as they are now: in full only when the bot
 * sent them all of its text in the last 30 minutes and may still send it. Asking shows nothing.
 *
 * @param database The database.
 * @param viewer The viewer and the case.
 * @param readCase Reads the case with its content.
 * @returns What confirming would be, or null when there's no such case.
 */
export async function decideConfirmation(
	database: Kysely<DB>,
	viewer: CaseViewer,
	readCase: ReadViewedCase
): Promise<DashboardConfirmation | null> {
	const cover = await readCaseCover(database, viewer.guildId, viewer.caseId);
	const needed = cover.filter(signal => signal.hasText).map(signal => signal.id);
	// What stands in the way even of someone sent every text there is.
	const blocker = confirmBlocker(cover, new Set(needed));

	if (blocker === "media") return { kind: "discord_only" };
	if (blocker === "withheld" || blocker === "removed")
		return { kind: "deletions_only", why: blocker };
	if (!needed.length) return { kind: "full", shown: new Set() };

	const answer = await answerCaseContent(database, viewer.viewerId, readCase);

	if (answer.status === "not_found") return null;
	if (answer.status === "unconfirmed") return { kind: "deletions_only", why: "unconfirmed" };

	const entries = new Map(answer.signals.map(signal => [signal.id, signal]));
	const unsendable = needed.filter(id => typeof entries.get(id)?.text !== "string");

	// A signal past what a case view lists has no entry, and was never sent.
	if (unsendable.length) {
		const reasons = new Set(unsendable.map(id => entries.get(id)?.hidden));
		const why: DeletionsOnlyReason = reasons.has("withheld")
			? "withheld"
			: reasons.has("no_access")
				? "no_access"
				: reasons.has("removed")
					? "removed"
					: "unseen";

		return { kind: "deletions_only", why };
	}

	const noted = await readShownText(viewer.guildId, viewer.caseId, viewer.viewerId);

	return needed.every(id => noted.has(id))
		? { kind: "full", shown: new Set(needed) }
		: { kind: "deletions_only", why: "unseen" };
}

/**
 * Says why confirming would do less than everything.
 *
 * @param confirmation What confirming would be.
 * @returns The reason, or null when it would do everything.
 */
export function describeConfirmation(confirmation: DashboardConfirmation): string | null {
	if (confirmation.kind === "full") return null;
	if (confirmation.kind === "discord_only") return DISCORD_ONLY_TEXT;

	return DELETIONS_ONLY_TEXT[confirmation.why];
}

/**
 * Gets what kind of confirmation it is, as the dashboard is told.
 *
 * @param confirmation What confirming would be.
 * @returns Its kind.
 */
export function confirmKind(confirmation: DashboardConfirmation): DashboardConfirmKind {
	return confirmation.kind;
}

/**
 * Holds what confirming is now against what the viewer was told it would be when they chose it, so
 * that what runs is what they chose, never quietly less or more.
 *
 * @param decided What confirming is now, or null when there's no such case.
 * @param expected What they were told it would be.
 * @returns How to apply it, or why it can't be as it stands.
 */
export function agreeConfirmation(
	decided: DashboardConfirmation | null,
	expected: "full" | "deletions_only" | undefined
): { readonly confirmation: Confirmation } | { readonly refusal: string } {
	if (!decided) return { refusal: "This case no longer exists." };
	if (decided.kind === "discord_only") return { refusal: DISCORD_ONLY_TEXT };
	if (decided.kind !== expected)
		return { refusal: "What confirming would do has changed. Check it again." };

	return {
		confirmation:
			decided.kind === "full"
				? { kind: "full", shown: decided.shown }
				: { kind: "deletions_only" }
	};
}

/**
 * Says what each verdict would do to a case's actions.
 *
 * @param database The database.
 * @param viewer The viewer and the case.
 * @param confirmation What confirming would be.
 * @returns What confirming would run and drop, and what a false positive would undo and drop.
 */
export async function planVerdicts(
	database: Kysely<DB>,
	{ guildId, caseId }: Pick<CaseViewer, "guildId" | "caseId">,
	confirmation: DashboardConfirmation
): Promise<VerdictPlan> {
	const actions: DetectionAction[] = await database
		.selectFrom("DetectionAction")
		.selectAll()
		.where("guild_id", "=", guildId)
		.where("case_id", "=", caseId)
		.orderBy("created_at")
		.orderBy("position")
		.execute();
	const enforcing = actions.filter(action => isEnforcement(action.type));
	const proposed = enforcing.filter(action => action.status === DetectionActionStatus.Proposed);
	const runs = proposed.filter(
		action =>
			confirmation.kind === "full" || action.type === DetectionActionType.DeleteContent
	);
	const isUndoable = (action: DetectionAction): boolean =>
		(action.status === DetectionActionStatus.Succeeded ||
			action.status === DetectionActionStatus.Running) &&
		action.undo_status === null &&
		isReversible(action);

	return {
		runs: runs.map(actionName),
		dropped: proposed.filter(action => !runs.includes(action)).map(actionName),
		undoes: enforcing.filter(isUndoable).map(actionName),
		cancels: enforcing
			.filter(
				action =>
					action.status === DetectionActionStatus.Proposed ||
					action.status === DetectionActionStatus.Pending
			)
			.map(actionName)
	};
}

/**
 * A moderator, as a history entry's actor.
 *
 * @param id The moderator.
 * @returns The actor.
 */
function moderator(id: string): Actor {
	return { type: DetectionActorType.Moderator, id };
}
