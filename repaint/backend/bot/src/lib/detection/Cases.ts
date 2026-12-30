import {
	DetectionAction,
	DetectionActionStatus,
	DetectionActionType,
	DetectionCaseStatus,
	DetectionCloseReason,
	DetectionGapReason,
	DetectionUndoStatus,
	DetectionActorType,
	DetectionCase,
	DetectionCaseEventType,
	DB,
	nextId
} from "@repaint/database";
import {
	WeightedSignal,
	alertBand,
	readSignalFacts,
	scoreSignals,
	isWithheldEvidence
} from "@repaint/config";
import { Kysely, sql } from "kysely";
import { GuildTransaction, json, isHeardChange } from "@lib/detection/Transaction.js";
import { eventBytes, DetectionGuildContext } from "@lib/detection/Types.js";
import { isVerdict, outcomeOf } from "@lib/detection/Totals.js";

/**
 * What a case's state is called, on its alert and in the dashboard.
 */
export const STATUS_TEXT: Record<DetectionCaseStatus, string> = {
	[DetectionCaseStatus.Open]: "Waiting for review",
	[DetectionCaseStatus.AutoResolved]: "Handled automatically",
	[DetectionCaseStatus.Confirmed]: "Confirmed",
	[DetectionCaseStatus.Dismissed]: "False positive",
	[DetectionCaseStatus.Expired]: "Expired"
};

/**
 * Why a case closed, in words.
 */
export const CLOSE_REASON_TEXT: Record<DetectionCloseReason, string> = {
	[DetectionCloseReason.Reviewed]: "A moderator reviewed it",
	[DetectionCloseReason.FlowPolicy]: "Its flow acts at this level without review",
	[DetectionCloseReason.OverflowClosed]:
		"The queue was full, and its flow closes new cases then",
	[DetectionCloseReason.OverflowExpired]:
		"The queue was full, and its flow makes room by expiring the oldest case",
	[DetectionCloseReason.AgeLimit]: "It passed the age limit for cases",
	[DetectionCloseReason.ClosedByStep]:
		"A step of its flow closed it, doing nothing to the member",
	[DetectionCloseReason.Routed]: "It moved to another flow"
};

/**
 * What a gap's input is called.
 */
const INPUT_NAMES: Readonly<Record<string, string>> = {
	message_text: "The message",
	account_text: "Names and tag",
	account_images: "Profile pictures",
	message_media: "Images and files",
	content_screen: "The content screen",
	custom_signals: "Custom signals",
	filter_bypass: "Filter bypass",
	blocked_terms: "Some blocked terms",
	automod_rules: "AutoMod rules",
	dictionaries: "Dictionaries",
	openai_fallback: "OpenAI's check",
	evidence_content: "The flagged text",
	flow_conditions: "A flow's conditions",
	scan_conditions: "Some scan checks",
	server_media: "Images and files, with no alert channel"
};

/**
 * Why a case couldn't move to another flow, in words.
 */
export const MOVE_REFUSAL_TEXT: Readonly<Record<string, string>> = {
	off: "that flow is off or past the plan's limit",
	differs: "that flow gathers cases differently",
	already_used: "that flow already used its signals",
	not_taken: "that flow's rules didn't open a case",
	queue_full: "that flow's queue is full"
};

/**
 * Why a check couldn't run, in words.
 */
const REASON_NAMES: Record<DetectionGapReason, string> = {
	[DetectionGapReason.Unavailable]: "unavailable",
	[DetectionGapReason.Timeout]: "timed out",
	[DetectionGapReason.Failed]: "failed",
	[DetectionGapReason.OverBudget]: "over the scan budget",
	[DetectionGapReason.Unsupported]: "not supported",
	[DetectionGapReason.MissingPermission]: "missing permission",
	[DetectionGapReason.StorageFull]: "storage full",
	[DetectionGapReason.Conditional]: "left out by a condition",
	[DetectionGapReason.NotEscalated]: "not passed on by OpenAI's check",
	[DetectionGapReason.SampledOut]: "left out by sampling"
};

/**
 * Why a flow's message deletion was dropped: every message it would delete was already gone.
 */
export const MESSAGES_DELETED_CODE = "messages_deleted";

/**
 * The history entry for flagged messages deleted in Discord rather than through Repaint.
 */
export const OUTSIDE_DELETION = "deleted_outside";

/**
 * Reads the messages a history entry says were deleted, from an alert, the dashboard or Discord.
 *
 * @param data The entry's data.
 * @returns The deleted messages' IDs, or none.
 */
export function readDeletedIds(data: unknown): string[] {
	if (typeof data !== "object" || data === null) return [];

	const action: unknown = Reflect.get(data, "action");
	const ids: unknown = Reflect.get(data, "message_ids");

	if ((action !== "delete" && action !== OUTSIDE_DELETION) || !Array.isArray(ids)) return [];

	return ids.filter((id): id is string => typeof id === "string");
}

/**
 * Why an action was left undone or failed, in words.
 */
const CODE_NAMES: Readonly<Record<string, string>> = {
	[MESSAGES_DELETED_CODE]: "someone deleted the messages first",
	scanning_off: "content isn't being scanned",
	signal_off: "the custom signal is off or gone",
	case_closed: "the case had closed",
	nothing_to_ask: "no message it may ask about",
	withheld_content: "not everything could be shown",
	not_all_shown: "the moderator wasn't shown all of the case",
	module_off: "AI Auto Moderation was turned off",
	missing_permissions: "missing permissions",
	foreign_channel: "the channel isn't this server's",
	recently_punished: "punished moments earlier",
	immune: "the member is immune",
	member_left: "the member left",
	already_banned: "already banned",
	no_member: "no member to punish",
	nothing_to_delete: "nothing left to delete",
	interrupted: "interrupted by a restart",
	executor_error: "unexpected error"
};

/**
 * Describes why an action was left undone or failed.
 *
 * @param code The action's error code.
 * @returns The reason, or the code itself when it has no words.
 */
export function describeCode(code: string): string {
	return CODE_NAMES[code] ?? code;
}

/**
 * Describes a check that couldn't run.
 *
 * @param gap What wasn't checked, and why.
 * @returns The line, such as "Images and files: not supported".
 */
export function describeGap(gap: {
	readonly input: string;
	readonly reason: DetectionGapReason;
}): string {
	const input =
		INPUT_NAMES[gap.input] ??
		gap.input
			.replace(/^custom_signal:/, "Custom signal ")
			.replace(
				/^plugin\.((?:own\.)?[a-z0-9_]+)\.?/,
				(_, app: string) => `Plugin app ${app} `
			)
			.trim();

	return `${input}: ${REASON_NAMES[gap.reason] ?? gap.reason}`;
}

/**
 * Says what of a signal's content nobody is shown, and why. A message's text and its images are
 * screened apart, and each reason is named only for what that screen said.
 *
 * @param evidence The signal's evidence.
 * @returns A sentence about the text, and one about the images, where either is withheld.
 */
export function describeWithheld(evidence: unknown): string[] {
	if (typeof evidence !== "object" || evidence === null) return [];

	const fields = new Map(Object.entries(evidence));
	const withheld = fields.get("withheld");
	const images = fields.get("linked") === true ? undefined : fields.get("images");
	const said: string[] = [];

	if (withheld === "sexual_minors")
		said.push("Its text is shown to nobody: flagged as sexual content involving minors.");
	else if (withheld === "unchecked")
		said.push("Its text is shown to nobody: it couldn't be screened.");
	else if (withheld !== undefined) said.push("Its text is shown to nobody.");

	if (images === "sexual") said.push("Its images are shown to nobody: flagged as sexual.");
	else if (images === "unchecked")
		said.push("Its images aren't shown: not all of them could be checked.");
	// Images follow their message's text, whose own sentence says why.
	else if (images !== undefined && images !== "cleared")
		said.push("Its images are shown to nobody.");

	return said;
}

/**
 * Checks whether an action is worth listing: alerts and logs go without saying.
 *
 * @param type The action's type.
 * @returns Whether it's listed.
 */
export function isShownAction(type: DetectionActionType): boolean {
	return type === DetectionActionType.DeleteContent || type === DetectionActionType.Infraction;
}

/**
 * Names what an action does.
 *
 * @param action The action.
 * @returns Its name, such as "Mute for 1h".
 */
export function actionName(action: Pick<DetectionAction, "type" | "params">): string {
	if (action.type === DetectionActionType.DeleteContent) return "Delete messages";
	if (action.type === DetectionActionType.AskJev) return "Ask Jev";
	if (action.type !== DetectionActionType.Infraction) return action.type;

	const params =
		typeof action.params === "object" && action.params !== null ? action.params : {};
	const name =
		"action" in params && typeof params.action === "string" ? params.action : "Punish";
	const duration =
		"duration" in params && typeof params.duration === "string" ? params.duration : null;

	return duration ? `${name} for ${duration}` : name;
}

/**
 * Describes where an action stands.
 *
 * @param action The action's status, undo status, and error code.
 * @returns Its state, such as "waiting for review".
 */
export function actionState(
	action: Pick<DetectionAction, "status" | "undo_status" | "error_code">
): string {
	const why = action.error_code ? describeCode(action.error_code) : null;
	const because = why ? `: ${why}` : "";

	if (action.undo_status === DetectionUndoStatus.Succeeded) return "undone";
	if (action.undo_status === DetectionUndoStatus.Failed) return `couldn't be undone${because}`;
	// Someone deleted the messages first, which is what the action would have done.
	if (action.error_code === MESSAGES_DELETED_CODE) return "already done";

	return {
		[DetectionActionStatus.Proposed]: "waiting for review",
		[DetectionActionStatus.Pending]: "queued",
		[DetectionActionStatus.Running]: "running",
		[DetectionActionStatus.Succeeded]: "done",
		[DetectionActionStatus.Failed]: `failed${because}`,
		[DetectionActionStatus.Cancelled]: why ? `skipped: ${why}` : "cancelled"
	}[action.status];
}

/**
 * What made a sampled message likelier to be scanned, in words.
 */
const PICK_REASON_NAMES: Readonly<Record<string, string>> = {
	priority_member: "its author had cases confirmed lately",
	moderator_mention: "it called a reviewer",
	shouting: "its channel was shouting",
	copied: "another member had just posted nearly the same",
	burst: "its channel had a burst of messages",
	pile_on: "replies were piling onto one message",
	quick_edit: "a message there had just been edited",
	peak: "its channel was peaking"
};

/**
 * Says what made sampling likelier to pick a signal's message.
 *
 * @param evidence The signal's evidence.
 * @returns The sentence, or null when nothing did.
 */
export function describeReadFor(evidence: unknown): string | null {
	const reasons: unknown =
		typeof evidence === "object" && evidence !== null
			? Reflect.get(evidence, "read_for")
			: undefined;
	const said = Array.isArray(reasons)
		? reasons.flatMap(reason => PICK_REASON_NAMES[String(reason)] ?? [])
		: [];

	return said.length ? `Likelier to be scanned because ${said.join(", and ")}.` : null;
}

/**
 * Checks whether a signal answers a question a flow asked Jev, which asks nothing more.
 *
 * @param evidence The signal's evidence.
 * @returns Whether it does.
 */
export function isAnswer(evidence: unknown): boolean {
	return (
		typeof evidence === "object" &&
		evidence !== null &&
		Reflect.get(evidence, "asked") === true
	);
}

/**
 * Each profile surface, in words.
 */
const SURFACE_NAMES: Readonly<Record<string, string>> = {
	username: "username",
	display_name: "display name",
	nickname: "nickname",
	avatar: "avatar",
	server_avatar: "server avatar",
	avatar_decoration: "avatar decoration",
	banner: "banner",
	server_banner: "server banner",
	server_tag: "server tag",
	custom_status: "custom status"
};

/**
 * Names a part of a member's profile, such as "Nickname".
 *
 * @param surface The surface.
 * @returns Its name.
 */
export function surfaceName(surface: string): string {
	const name = SURFACE_NAMES[surface] ?? surface;

	return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * Says which parts of a member's profile a finding was read from.
 *
 * @param evidence The signal's evidence.
 * @returns The sentence, or null for a finding about a message.
 */
export function describeProfile(evidence: unknown): string | null {
	const surfaces: unknown =
		typeof evidence === "object" && evidence !== null
			? Reflect.get(evidence, "account_surfaces")
			: undefined;
	const said = Array.isArray(surfaces)
		? surfaces.flatMap(surface => SURFACE_NAMES[String(surface)] ?? [])
		: [];

	return said.length ? `Read from their ${said.join(", ")}.` : null;
}

/**
 * The most overdue cases one pass expires.
 */
const MAX_OVERDUE_CASES = 500;

/**
 * Who or what did something.
 */
export interface Actor {
	/** The kind of actor. */
	readonly type: DetectionActorType;

	/** The moderator's or flow's ID, or null for Repaint itself. */
	readonly id: string | null;
}

/**
 * Repaint's own housekeeping, such as expiry.
 */
export const SYSTEM_ACTOR: Actor = { type: DetectionActorType.System, id: null };

/**
 * Names a flow as the actor.
 *
 * @param flowId The flow.
 * @returns The actor.
 */
export function flowActor(flowId: string): Actor {
	return { type: DetectionActorType.Flow, id: flowId };
}

/**
 * Adds an entry to a case's history, with the case's state after it.
 *
 * @param transaction The server's transaction.
 * @param row The case, as it is after the entry.
 * @param type What happened.
 * @param actor Who or what did it.
 * @param data Details that hold no member content.
 * @returns A promise that resolves once the entry is written.
 */
export async function writeEvent(
	transaction: GuildTransaction,
	row: Pick<DetectionCase, "id" | "status" | "score" | "band">,
	type: DetectionCaseEventType,
	actor: Actor,
	data: Record<string, unknown>
): Promise<void> {
	const size = eventBytes(data);
	const id = await nextId(transaction.trx, transaction.guildId, "DetectionCaseEvent");

	await transaction.trx
		.insertInto("DetectionCaseEvent")
		.values({
			guild_id: transaction.guildId,
			id,
			case_id: row.id,
			type,
			actor_type: actor.type,
			actor_id: actor.id,
			status: row.status,
			score: row.score,
			band: row.band,
			data: json(data),
			created_at: transaction.now,
			size
		})
		.execute();

	transaction.usedBytes += size;

	if (isHeardChange(type))
		transaction.changes.push({ caseId: row.id, eventId: id, type, status: row.status, data });
}

/**
 * Reads the signals attached to a case, with the weights they attached with.
 *
 * @param transaction The server's transaction.
 * @param caseId The case.
 * @returns The signals.
 */
export async function loadAttachedSignals(
	transaction: GuildTransaction,
	caseId: number
): Promise<WeightedSignal[]> {
	const rows = await transaction.trx
		.selectFrom("DetectionCaseSignal as link")
		.innerJoin("DetectionSignal as signal", join =>
			join
				.onRef("signal.guild_id", "=", "link.guild_id")
				.onRef("signal.id", "=", "link.signal_id")
		)
		.select([
			"signal.id",
			"signal.kind",
			"signal.source",
			"signal.confidence",
			"signal.fallback",
			"signal.expires_at",
			"signal.member_id",
			"signal.channel_id",
			"signal.observed_at",
			"signal.facts",
			"link.weight"
		])
		.where("link.guild_id", "=", transaction.guildId)
		.where("link.case_id", "=", caseId)
		.execute();

	return rows.map(row => ({
		id: row.id,
		kind: row.kind,
		source: row.source,
		confidence: row.confidence,
		fallback: row.fallback,
		expiresAt: row.expires_at,
		weight: row.weight,
		context: {
			memberId: row.member_id,
			channelId: row.channel_id,
			observedAt: row.observed_at,
			facts: readSignalFacts(row.facts)
		}
	}));
}

/**
 * Works an open case's score out again after some of its signals expired. The case stays open, and
 * nothing acts: only new signals do that.
 *
 * @param transaction The server's transaction.
 * @param context The server's settings, for the flow's bands.
 * @param row The open case, whose next expiry has passed.
 * @returns The updated case.
 */
export async function refreshCase(
	transaction: GuildTransaction,
	context: DetectionGuildContext,
	row: DetectionCase
): Promise<DetectionCase> {
	const { trx, guildId, now } = transaction;
	const signals = await loadAttachedSignals(transaction, row.id);
	const flow = context.config.flows.find(candidate => candidate.id === row.flow_id);
	// The score depends only on the weights fixed at attach time, not on the flow's current rules.
	const scored = scoreSignals(signals, { threshold: 0, strong_weight: 0, min_kinds: 0 }, now);
	const since = row.next_expiry_at ?? row.updated_at;
	const expired = signals.filter(
		signal => signal.weight > 0 && signal.expiresAt >= since && signal.expiresAt <= now
	);
	const updated = await trx
		.updateTable("DetectionCase")
		.set({
			score: scored.score,
			// A removed flow has no bands to measure with, so the band stays as it was.
			band: flow ? alertBand(scored.score, flow) : row.band,
			next_expiry_at: scored.nextExpiryAt,
			updated_at: now
		})
		.where("guild_id", "=", guildId)
		.where("id", "=", row.id)
		.returningAll()
		.executeTakeFirstOrThrow();

	if (expired.length)
		await writeEvent(
			transaction,
			updated,
			DetectionCaseEventType.SignalsExpired,
			SYSTEM_ACTOR,
			{
				signal_ids: expired.map(signal => signal.id),
				previous_score: row.score
			}
		);

	return updated;
}

/**
 * Drops a case's actions that haven't started.
 *
 * @param transaction The server's transaction.
 * @param caseId The case.
 * @param statuses Which unstarted actions to drop.
 * @returns The dropped actions' IDs.
 */
export async function cancelActions(
	transaction: GuildTransaction,
	caseId: number,
	statuses: readonly DetectionActionStatus[]
): Promise<number[]> {
	const rows = await transaction.trx
		.updateTable("DetectionAction")
		.set({ status: DetectionActionStatus.Cancelled })
		.where("guild_id", "=", transaction.guildId)
		.where("case_id", "=", caseId)
		.where("status", "in", statuses)
		.returning("id")
		.execute();

	return rows.map(row => row.id);
}

/**
 * Closes a case and records why.
 *
 * @param transaction The server's transaction.
 * @param row The case.
 * @param close The status it ends in, why, who closed it, and details for the history.
 * @returns The closed case.
 */
export async function closeCase(
	transaction: GuildTransaction,
	row: DetectionCase,
	close: {
		readonly status: DetectionCaseStatus;
		readonly reason: DetectionCloseReason;
		readonly actor: Actor;
		readonly data?: Record<string, unknown>;
	}
): Promise<DetectionCase> {
	const updated = await transaction.trx
		.updateTable("DetectionCase")
		.set({
			status: close.status,
			close_reason: close.reason,
			closed_at: transaction.now,
			closed_by_type: close.actor.type,
			closed_by_id: close.actor.id,
			next_expiry_at: null,
			updated_at: transaction.now
		})
		.where("guild_id", "=", transaction.guildId)
		.where("id", "=", row.id)
		.returningAll()
		.executeTakeFirstOrThrow();

	await writeEvent(transaction, updated, DetectionCaseEventType.StatusChanged, close.actor, {
		...close.data,
		from: row.status,
		reason: close.reason
	});

	const outcome = outcomeOf(updated.status, updated.close_reason, updated.closed_by_type);

	transaction.totals.closed(
		row,
		updated,
		isVerdict(outcome) ? await signalKinds(transaction, row.id) : []
	);

	return updated;
}

/**
 * Lists a case's signal kinds.
 *
 * @param transaction The server's transaction.
 * @param caseId The case.
 * @returns The kinds.
 */
async function signalKinds(transaction: GuildTransaction, caseId: number): Promise<string[]> {
	const rows = await transaction.trx
		.selectFrom("DetectionCaseSignal as link")
		.innerJoin("DetectionSignal as signal", join =>
			join
				.onRef("signal.guild_id", "=", "link.guild_id")
				.onRef("signal.id", "=", "link.signal_id")
		)
		.select("signal.kind")
		.distinct()
		.where("link.guild_id", "=", transaction.guildId)
		.where("link.case_id", "=", caseId)
		.execute();

	return rows.map(row => row.kind);
}

/**
 * Expires a case: it was never reviewed, so its proposals are dropped.
 *
 * @param transaction The server's transaction.
 * @param row The open case.
 * @param reason Why it expires.
 * @param actor Who or what expired it.
 * @returns The expired case.
 */
export async function expireCase(
	transaction: GuildTransaction,
	row: DetectionCase,
	reason: DetectionCloseReason,
	actor: Actor
): Promise<DetectionCase> {
	const cancelled = await cancelActions(transaction, row.id, [DetectionActionStatus.Proposed]);

	return closeCase(transaction, row, {
		status: DetectionCaseStatus.Expired,
		reason,
		actor,
		data: { cancelled }
	});
}

/**
 * Expires the open cases past the tier's case age limit.
 *
 * @param transaction The server's transaction.
 * @param context The server's limits.
 * @returns How many cases expired.
 */
export async function expireOverdueCases(
	transaction: GuildTransaction,
	context: DetectionGuildContext
): Promise<number> {
	const cutoff = new Date(
		transaction.now.getTime() - context.limit("case_age_days") * 86_400_000
	);
	const overdue = await transaction.trx
		.selectFrom("DetectionCase")
		.selectAll()
		.where("guild_id", "=", transaction.guildId)
		.where("status", "=", DetectionCaseStatus.Open)
		.where("opened_at", "<=", cutoff)
		.orderBy("opened_at")
		.limit(MAX_OVERDUE_CASES)
		.execute();

	for (const row of overdue)
		await expireCase(transaction, row, DetectionCloseReason.AgeLimit, SYSTEM_ACTOR);

	return overdue.length;
}

/**
 * How confirming a case is applied where what its moderator was shown is known, as from the
 * dashboard. Nobody confirms content they haven't been shown.
 *
 * - `deletions_only`: only the proposed deletions run.
 * - `full`: everything proposed runs, which takes that all the case's text was among `shown`.
 */
export type Confirmation =
	| { readonly kind: "deletions_only" }
	| { readonly kind: "full"; readonly shown: ReadonlySet<number> };

/**
 * One signal attached to a case, as far as confirming cares what there is to see.
 */
export interface CoveredSignal {
	/** The signal's ID. */
	readonly id: number;

	/** Whether text is kept for it, which has to have been shown. */
	readonly hasText: boolean;

	/** Whether its text was kept once and isn't any more, so nobody can be shown it. */
	readonly isRemoved: boolean;

	/** Whether something of it is shown to nobody. */
	readonly isWithheld: boolean;

	/** Whether its message had images, which the dashboard doesn't show. */
	readonly hasMedia: boolean;
}

/**
 * Why a case can't be confirmed in full from what was shown, the weightiest first.
 */
export type ConfirmBlocker = "media" | "withheld" | "removed" | "unseen";

/**
 * Reads what each signal attached to a case holds to be seen, without reading any of it.
 *
 * @param database The database, or a transaction on it.
 * @param guildId The server.
 * @param caseId The case.
 * @returns The signals.
 */
export async function readCaseCover(
	database: Kysely<DB>,
	guildId: string,
	caseId: number
): Promise<CoveredSignal[]> {
	const rows = await database
		.selectFrom("DetectionCaseSignal as link")
		.innerJoin("DetectionSignal as signal", join =>
			join
				.onRef("signal.guild_id", "=", "link.guild_id")
				.onRef("signal.id", "=", "link.signal_id")
		)
		.select(eb => [
			"signal.id",
			"signal.evidence",
			"signal.content_removed_at",
			// A message with only files keeps empty text beside their links.
			eb
				.and([
					eb("signal.content", "is not", null),
					sql<boolean>`${eb.ref("signal.content")} ->> 'text' is distinct from ''`
				])
				.as("has_content")
		])
		.where("link.guild_id", "=", guildId)
		.where("link.case_id", "=", caseId)
		.execute();

	return rows.map(row => ({
		id: row.id,
		hasText: Boolean(row.has_content),
		isRemoved: row.content_removed_at !== null,
		isWithheld: isWithheldEvidence(row.evidence),
		hasMedia:
			typeof row.evidence === "object" && row.evidence !== null && "images" in row.evidence
	}));
}

/**
 * Says what keeps a case from being confirmed in full.
 *
 * @param signals Every signal attached to the case.
 * @param shown The signals whose text the moderator was sent and may still be sent.
 * @returns What stands in the way, the weightiest first, or null when everything there is to see
 * was shown.
 */
export function confirmBlocker(
	signals: readonly CoveredSignal[],
	shown: ReadonlySet<number>
): ConfirmBlocker | null {
	// A case with images is confirmed only from its alert, where the images are.
	if (signals.some(signal => signal.hasMedia)) return "media";
	if (signals.some(signal => signal.isWithheld)) return "withheld";
	if (signals.some(signal => signal.isRemoved)) return "removed";

	return signals.some(signal => signal.hasText && !shown.has(signal.id)) ? "unseen" : null;
}
