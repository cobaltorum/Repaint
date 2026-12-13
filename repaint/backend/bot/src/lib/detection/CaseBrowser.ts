import {
	CoveredMediaSchema,
	MODERATOR_FLAG_KIND,
	coverageGaps,
	readFlag,
	riskKind,
	SignalTextContentSchema
} from "@repaint/config";
import {
	DB,
	DetectionActionStatus,
	DetectionActorType,
	DetectionCase,
	DetectionCaseEvent,
	DetectionCaseEventType,
	DetectionCaseStatus,
	DetectionCloseReason,
	DetectionGapReason,
	DetectionSubjectType,
	DetectionUndoStatus,
	MessageDeletionSource,
	SignalSource
} from "@repaint/database";
import {
	DashboardCaseActor,
	DashboardCaseDetail,
	DashboardCaseEntry,
	DashboardCaseQuery,
	DashboardCaseSignal,
	DashboardCaseSubject,
	DashboardCaseSummary,
	DashboardChannelName,
	DashboardPerson,
	DashboardSourceMark,
	DashboardCaseContent,
	DashboardSignalContent
} from "@repaint/dashboard-contracts";
import { Kysely } from "kysely";
import { LineSignal, PluginLine, readPluginLines } from "@lib/plugins/Cases.js";
import {
	CLOSE_REASON_TEXT,
	MOVE_REFUSAL_TEXT,
	STATUS_TEXT,
	actionName,
	actionState,
	describeCode,
	describeGap,
	describeProfile,
	describeReadFor,
	describeWithheld,
	isShownAction,
	OUTSIDE_DELETION
} from "@lib/detection/Cases.js";
import { CaseDetail, CaseSignal } from "@lib/detection/DetectionStore.js";
import { readAgeConfirmation } from "@lib/Dashboard.js";
import { isProfileEvidence } from "@lib/detection/Alerts.js";

/**
 * How many cases one page lists.
 */
export const CASE_PAGE_SIZE = 25;

/**
 * The most signals one case view lists, the newest.
 */
const MAX_LISTED_SIGNALS = 100;

/**
 * The most history entries one case view lists, the newest.
 */
const MAX_LISTED_ENTRIES = 200;

/**
 * The order source marks come in, which is the order their colours take precedence.
 */
const SOURCE_ORDER: readonly SignalSource[] = [
	SignalSource.Content,
	SignalSource.Risk,
	SignalSource.Plugin,
	SignalSource.Report
];

/**
 * What an actor is called where it isn't a person.
 */
const ACTOR_LABELS: Record<DetectionActorType, string> = {
	[DetectionActorType.Moderator]: "A moderator",
	[DetectionActorType.Flow]: "Its flow",
	[DetectionActorType.Plugin]: "A plugin",
	[DetectionActorType.System]: "Repaint"
};

/**
 * What describing cases looks up outside the database.
 */
export interface CaseLookups {
	/**
	 * Gets the name the server knows a signal kind by.
	 *
	 * @param kind The kind.
	 * @returns Its name.
	 */
	kindLabel(kind: string): Promise<string>;

	/** Writes plugin signals' lines, free text hidden. */
	pluginLines?(signals: readonly LineSignal[]): Promise<ReadonlyMap<number, PluginLine>>;

	/**
	 * Gets a member's or former member's names.
	 *
	 * @param userId The user.
	 * @returns Their names, as far as Discord gives them.
	 */
	person(userId: string): Promise<DashboardPerson>;

	/**
	 * Gets a channel's name, as the viewer may be told it.
	 *
	 * @param channelId The channel.
	 * @returns The channel, named only where the viewer can see it.
	 */
	channel(channelId: string): Promise<DashboardChannelName>;

	/**
	 * Checks whether the viewer can read what's posted in a channel. Without it, nobody can.
	 *
	 * @param channelId The channel.
	 * @returns Whether they can.
	 */
	canRead?(channelId: string): Promise<boolean>;

	/**
	 * Checks whether the viewer may see whom the server banned. Without it, they may not.
	 *
	 * @returns Whether they may.
	 */
	seesBans?(): boolean;
}

/**
 * One page of a server's cases.
 */
export interface CasePage {
	/** The cases, with the sources of each one's signals. */
	readonly rows: readonly (DetectionCase & { readonly sources: DashboardSourceMark[] })[];

	/** How many cases match, over every page. */
	readonly total: number;

	/** The page, which is the last one when the one asked for is past it. */
	readonly page: number;
}

/**
 * What a history entry is described with.
 */
interface EntryContext {
	/** Names what the entry mentions. */
	readonly lookups: CaseLookups;

	/** The entry. */
	readonly event: DetectionCaseEvent;

	/** The entry's data, read field by field. */
	readonly data: Readonly<Record<string, unknown>>;

	/** Each of the case's signals' source. */
	readonly marks: ReadonlyMap<number, DashboardSourceMark>;

	/** Each of the case's actions' name. */
	readonly actionNames: ReadonlyMap<number, string>;
}

/**
 * Picks the signals a case view lists: the newest, up to its limit.
 *
 * @param detail The case.
 * @returns The listed signals, the newest first.
 */
export function listedSignals(detail: CaseDetail): CaseSignal[] {
	return [...detail.signals].reverse().slice(0, MAX_LISTED_SIGNALS);
}

/**
 * Gets a value, or what stands in for it once its time is up, so one slow answer from Discord
 * doesn't cost the whole reply.
 *
 * @param found The value being looked up.
 * @param ms How long there is, in milliseconds.
 * @param fallback What to give once the time is up.
 * @returns The value, or the fallback.
 */
export function withinTime<Value>(
	found: Promise<Value>,
	ms: number,
	fallback: Value
): Promise<Value> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => resolve(fallback), Math.max(0, ms));

		found.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}

/**
 * Lists a server's cases. A page past the last one gives the last one, since cases leave a list
 * while someone reads it.
 *
 * @param database The database.
 * @param guildId The server.
 * @param query Which cases, in what order, and which page.
 * @returns The page, and how many cases match.
 */
export async function listCases(
	database: Kysely<DB>,
	guildId: string,
	query: DashboardCaseQuery
): Promise<CasePage> {
	const matching = matchingCases(database, guildId, query);
	const counted = await matching
		.select(eb => eb.fn.countAll<string>().as("count"))
		.executeTakeFirstOrThrow();
	const total = Number(counted.count);
	const page = Math.min(query.page, Math.max(1, Math.ceil(total / CASE_PAGE_SIZE)));
	const direction = query.sort === "newest" ? "desc" : "asc";
	const rows = await matching
		.selectAll("case")
		.$if(query.sort === "score", builder => builder.orderBy("case.score", "desc"))
		.orderBy("case.opened_at", direction)
		.orderBy("case.id", direction)
		.limit(CASE_PAGE_SIZE)
		.offset((page - 1) * CASE_PAGE_SIZE)
		.execute();
	const marks = await readSourceMarks(
		database,
		guildId,
		rows.map(row => row.id)
	);

	return { rows: rows.map(row => ({ ...row, sources: marks.get(row.id) ?? [] })), total, page };
}

/**
 * Selects a server's cases that match a list's filters, unordered and unpaged.
 *
 * @param database The database.
 * @param guildId The server.
 * @param query The list's filters. The Queue holds only open cases.
 * @returns The matching cases, as `case`.
 */
export function matchingCases(database: Kysely<DB>, guildId: string, query: DashboardCaseQuery) {
	const { flowId, memberId, openedFrom, openedBefore, source } = query;
	const status = query.view === "queue" ? DetectionCaseStatus.Open : query.status;
	let matching = database
		.selectFrom("DetectionCase as case")
		.where("case.guild_id", "=", guildId);

	if (status) matching = matching.where("case.status", "=", status);
	if (flowId) matching = matching.where("case.flow_id", "=", flowId);
	if (memberId) matching = matching.where("case.member_id", "=", memberId);
	if (openedFrom !== undefined)
		matching = matching.where("case.opened_at", ">=", new Date(openedFrom));
	if (openedBefore !== undefined)
		matching = matching.where("case.opened_at", "<", new Date(openedBefore));
	if (source)
		matching = matching.where(eb =>
			eb.exists(
				eb
					.selectFrom("DetectionCaseSignal as link")
					.innerJoin("DetectionSignal as signal", join =>
						join
							.onRef("signal.guild_id", "=", "link.guild_id")
							.onRef("signal.id", "=", "link.signal_id")
					)
					.select("signal.id")
					.whereRef("link.guild_id", "=", "case.guild_id")
					.whereRef("link.case_id", "=", "case.id")
					.where("signal.source", "=", source)
			)
		);

	return matching;
}

/**
 * Lists the flows a server's cases came from, removed flows included, each by its newest name.
 *
 * @param database The database.
 * @param guildId The server.
 * @returns The flows, by name.
 */
export async function listCaseFlows(
	database: Kysely<DB>,
	guildId: string
): Promise<{ id: string; name: string }[]> {
	const rows = await database
		.selectFrom("DetectionCase")
		.select(["flow_id", "flow_name"])
		.distinctOn("flow_id")
		.where("guild_id", "=", guildId)
		.orderBy("flow_id")
		.orderBy("opened_at", "desc")
		.execute();

	return rows
		.map(row => ({ id: row.flow_id, name: row.flow_name }))
		.sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Makes lookups that ask for each member, channel, and kind once, however often a reply names
 * them.
 *
 * @param lookups The lookups.
 * @returns The same lookups, remembering their answers.
 */
export function rememberLookups(lookups: CaseLookups): CaseLookups {
	return {
		kindLabel: remember(kind => lookups.kindLabel(kind)),
		person: remember(id => lookups.person(id)),
		channel: remember(id => lookups.channel(id)),
		canRead: remember(async id => (await lookups.canRead?.(id)) === true),
		seesBans: () => lookups.seesBans?.() === true,
		pluginLines: lookups.pluginLines?.bind(lookups)
	};
}

/**
 * Describes one row of a case list.
 *
 * @param lookups Names what the row mentions.
 * @param row The case.
 * @param sources The sources of its signals.
 * @returns The row.
 */
export async function describeSummary(
	lookups: CaseLookups,
	row: DetectionCase,
	sources: readonly DashboardSourceMark[]
): Promise<DashboardCaseSummary> {
	return {
		id: row.id,
		flowName: row.flow_name,
		status: row.status,
		score: row.score,
		band: row.band,
		sources,
		subject: await describeSubject(lookups, row),
		openedAt: row.opened_at.getTime(),
		updatedAt: row.updated_at.getTime(),
		closedAt: row.closed_at?.getTime() ?? null,
		isEscalated: row.escalated_at !== null
	};
}

/**
 * Describes everything the case view shows, holding no flagged content.
 *
 * @param lookups Names what the case mentions. What it says about channels decides which of their
 * names the viewer is told.
 * @param detail The case, read without its content.
 * @param alert Where the case's alert is, if it has one.
 * @param now The current time, which says which of an open case's signals still count.
 * @returns The case.
 */
export async function describeCase(
	lookups: CaseLookups,
	detail: CaseDetail,
	alert: { readonly channel_id: string; readonly message_id: string } | null,
	now: Date
): Promise<Omit<DashboardCaseDetail, "links">> {
	const { case: row, signals, events, actions } = detail;
	const marks = new Map(signals.map(signal => [signal.id, markOf(signal)]));
	const newest = listedSignals(detail);
	const listed = events.slice(-MAX_LISTED_ENTRIES);
	const actionNames = new Map(actions.map(action => [action.id, actionName(action)]));
	const lines = await lookups.pluginLines?.(newest);

	return {
		...(await describeSummary(lookups, row, uniqueMarks([...marks.values()]))),
		closedBy:
			row.closed_by_type === null
				? null
				: await describeActor(lookups, row, row.closed_by_type, row.closed_by_id),
		closeReason: row.close_reason ? CLOSE_REASON_TEXT[row.close_reason] : null,
		signals: await Promise.all(
			newest.map(signal =>
				describeSignal(lookups, row, signal, now, lines?.get(signal.id)?.screened)
			)
		),
		omittedSignals: signals.length - newest.length,
		history: await Promise.all(
			listed.map(event =>
				describeEntry(row, {
					lookups,
					event,
					data: readData(event.data),
					marks,
					actionNames
				})
			)
		),
		omittedEntries: events.length - listed.length,
		actions: actions
			.filter(action => isShownAction(action.type))
			.map(action => ({
				id: action.id,
				text: `${actionName(action)}: ${actionState(action)}`
			})),
		notChecked: coverageGaps(detail.coverage).map(describeGap),
		alertUrl: alert ? messageURL(row.guild_id, alert.channel_id, alert.message_id) : null
	};
}

/**
 * Reads the sources of each case's signals.
 *
 * @param database The database.
 * @param guildId The server.
 * @param caseIds The cases.
 * @returns Each case's marks, in order.
 */
export async function readSourceMarks(
	database: Kysely<DB>,
	guildId: string,
	caseIds: readonly number[]
): Promise<Map<number, DashboardSourceMark[]>> {
	const marks = new Map<number, DashboardSourceMark[]>();

	if (!caseIds.length) return marks;

	const rows = await database
		.selectFrom("DetectionCaseSignal as link")
		.innerJoin("DetectionSignal as signal", join =>
			join
				.onRef("signal.guild_id", "=", "link.guild_id")
				.onRef("signal.id", "=", "link.signal_id")
		)
		.select(["link.case_id", "signal.source", "signal.plugin_app_id"])
		.distinct()
		.where("link.guild_id", "=", guildId)
		.where("link.case_id", "in", caseIds)
		.execute();

	for (const row of rows) {
		const found = marks.get(row.case_id) ?? [];

		found.push({ source: row.source, app: row.plugin_app_id });
		marks.set(row.case_id, found);
	}

	for (const found of marks.values()) found.sort(compareMarks);

	return marks;
}

/**
 * Orders two source marks.
 *
 * @param left One mark.
 * @param right The other.
 * @returns Their order.
 */
function compareMarks(left: DashboardSourceMark, right: DashboardSourceMark): number {
	return (
		SOURCE_ORDER.indexOf(left.source) - SOURCE_ORDER.indexOf(right.source) ||
		(left.app ?? "").localeCompare(right.app ?? "")
	);
}

/**
 * Gets a signal's source mark.
 *
 * @param signal The signal.
 * @returns Its mark.
 */
function markOf(signal: Pick<CaseSignal, "source" | "plugin_app_id">): DashboardSourceMark {
	return { source: signal.source, app: signal.plugin_app_id };
}

/**
 * Lists each mark once, in order.
 *
 * @param marks The marks.
 * @returns The distinct marks.
 */
function uniqueMarks(marks: readonly DashboardSourceMark[]): DashboardSourceMark[] {
	return [...new Map(marks.map(mark => [`${mark.source}:${mark.app}`, mark])).values()].sort(
		compareMarks
	);
}

/**
 * Remembers what a lookup answered for each key.
 *
 * @param read The lookup.
 * @returns The lookup, asking once for each key.
 */
function remember<Value>(read: (key: string) => Promise<Value>): (key: string) => Promise<Value> {
	const known = new Map<string, Promise<Value>>();

	return key => {
		const found = known.get(key) ?? read(key);

		known.set(key, found);

		return found;
	};
}

/**
 * Describes what a case is about.
 *
 * @param lookups Names the member and channel.
 * @param row The case.
 * @returns The subject.
 */
async function describeSubject(
	lookups: CaseLookups,
	row: DetectionCase
): Promise<DashboardCaseSubject> {
	return {
		type: row.subject_type,
		id: row.subject_id,
		member: row.member_id ? await lookups.person(row.member_id) : null,
		channel:
			row.subject_type === DetectionSubjectType.Channel
				? await lookups.channel(row.subject_id)
				: null
	};
}

/**
 * Describes one of a case's signals, without its content.
 *
 * @param lookups Names its kind and channel.
 * @param row The case.
 * @param signal The signal.
 * @param now The current time.
 * @returns The signal.
 */
async function describeSignal(
	lookups: CaseLookups,
	row: DetectionCase,
	signal: CaseSignal,
	now: Date,
	line: string | undefined
): Promise<DashboardCaseSignal> {
	const channelId =
		signal.subject_type === DetectionSubjectType.Message ? signal.channel_id : null;

	return {
		id: signal.id,
		label: await lookups.kindLabel(signal.kind),
		mark: markOf(signal),
		confidence: signal.confidence,
		isFallback: signal.fallback,
		weight: signal.weight,
		// A closed case's score stays as it was, so nothing about it expires further.
		isCounted: signal.expires_at > (row.closed_at ?? now),
		observedAt: signal.observed_at.getTime(),
		expiresAt: signal.expires_at.getTime(),
		message: channelId
			? {
					url: messageURL(row.guild_id, channelId, signal.subject_id),
					channel: await lookups.channel(channelId)
				}
			: null,
		withheld: describeWithheld(signal.evidence),
		hasText: signal.hasContent,
		hasCheckedImages: hasCheckedImages(signal.evidence),
		readFor: describeReadFor(signal.evidence),
		...(line ? { line } : {}),
		profile: describeProfile(signal.evidence),
		...(signal.kind === MODERATOR_FLAG_KIND.kind
			? { flag: await describeFlag(lookups, signal) }
			: {}),
		...(signal.kind === riskKind("banned_name")
			? { resembles: await describeResemblance(lookups, signal.related) }
			: {})
	};
}

/**
 * Names the banned member a name resembles, to those who may see the server's bans.
 *
 * @param lookups Names the member, and says whether the viewer may see bans.
 * @param related The signal's related subjects, the banned member first.
 * @returns The banned member, or null for a viewer who may not see bans.
 */
async function describeResemblance(
	lookups: CaseLookups,
	related: unknown
): Promise<{ member: DashboardPerson | null }> {
	const [first] = Array.isArray(related) ? related : [];
	const id =
		typeof first === "object" &&
		first !== null &&
		"id" in first &&
		typeof first.id === "string"
			? first.id
			: null;

	return { member: id && lookups.seesBans?.() ? await lookups.person(id) : null };
}

/**
 * Says who flagged something, and why. A reason about a message can repeat what it said, so it
 * goes only to those who can read the message's channel.
 *
 * @param lookups Names the moderator, and checks what the viewer can read.
 * @param signal The flag.
 * @returns Who flagged it, and the reason where the viewer may see it.
 */
async function describeFlag(
	lookups: CaseLookups,
	signal: CaseSignal
): Promise<{ by: DashboardPerson; reason: string | null; isReasonHidden: boolean } | undefined> {
	const flag = readFlag(signal.evidence);

	if (!flag) return undefined;

	const isHidden =
		flag.reason !== null &&
		signal.subject_type === DetectionSubjectType.Message &&
		!(signal.channel_id && (await lookups.canRead?.(signal.channel_id)));

	return {
		by: await lookups.person(flag.moderatorId),
		reason: isHidden ? null : flag.reason,
		isReasonHidden: isHidden
	};
}

/**
 * Checks whether a signal has images that passed their check, which its case's alert links.
 *
 * @param evidence The signal's evidence.
 * @returns Whether it does.
 */
function hasCheckedImages(evidence: unknown): boolean {
	const data = readData(evidence);

	return data.images === "cleared" && CoveredMediaSchema.safeParse(data.media).success;
}

/**
 * Describes who or what did something to a case.
 *
 * @param lookups Names a moderator.
 * @param row The case.
 * @param type What kind of actor it was.
 * @param actorId Who it was, for a moderator.
 * @returns The actor.
 */
async function describeActor(
	lookups: CaseLookups,
	row: DetectionCase,
	type: DetectionActorType,
	actorId: string | null
): Promise<DashboardCaseActor> {
	return {
		type,
		person:
			type === DetectionActorType.Moderator && actorId
				? await lookups.person(actorId)
				: null,
		label: type === DetectionActorType.Flow ? `The ${row.flow_name} flow` : ACTOR_LABELS[type]
	};
}

/**
 * Describes one history entry. Its data is read field by field, so nothing in it reaches the
 * dashboard unless it's named here.
 *
 * @param row The case.
 * @param context The entry, and what describing it reads.
 * @returns The entry.
 */
async function describeEntry(
	row: DetectionCase,
	context: EntryContext
): Promise<DashboardCaseEntry> {
	const { event, data, lookups } = context;
	const signalId = readId(data, "signal_id");
	const source = readText(data, "source");
	const mark =
		event.type === DetectionCaseEventType.SignalAttached
			? ((signalId === null ? undefined : context.marks.get(signalId)) ??
				(isSource(source) ? { source, app: null } : null))
			: null;

	return {
		id: event.id,
		at: event.created_at.getTime(),
		text: await entryText(context),
		actor: await describeActor(lookups, row, event.actor_type, event.actor_id),
		score: event.score,
		mark
	};
}

/**
 * Says what a history entry records.
 *
 * @param context The entry, and what describing it reads.
 * @returns The words.
 */
async function entryText(context: EntryContext): Promise<string> {
	const { event, data } = context;

	switch (event.type) {
		case DetectionCaseEventType.Opened:
			return "Case opened";
		case DetectionCaseEventType.SignalAttached:
			return attachedText(context);
		case DetectionCaseEventType.SignalsExpired: {
			const expired = readCount(data, "signal_ids");

			return `${expired} signal${expired === 1 ? "" : "s"} stopped counting`;
		}
		case DetectionCaseEventType.BandRaised:
			return "The score reached a higher alert band";
		case DetectionCaseEventType.CoverageGap: {
			const gap = describeGap({
				input: readText(data, "input") ?? "",
				reason: readGapReason(data)
			});
			// An entry for skipped messages gathers an hour of one channel's.
			const count: unknown =
				typeof data === "object" && data !== null ? Reflect.get(data, "count") : null;

			return `Not checked: ${gap}${typeof count === "number" && count > 1 ? `, ${count} messages` : ""}`;
		}
		case DetectionCaseEventType.ActionsDecided:
			return decidedText(context);
		case DetectionCaseEventType.ActionCompleted:
		case DetectionCaseEventType.ActionUndone:
			return actionResultText(context);
		case DetectionCaseEventType.StatusChanged:
			return statusText(event.status, readText(data, "reason"));
		case DetectionCaseEventType.ModeratorAction:
			return moderatorText(data);
		case DetectionCaseEventType.Escalated:
			return "A step escalated it, so it waits for a moderator";
		case DetectionCaseEventType.Moved:
			return movedText(data);
		case DetectionCaseEventType.MoveRefused:
			return `Couldn't move to ${quoteFlow(readText(data, "to_flow_name"))}: ${MOVE_REFUSAL_TEXT[readText(data, "why") ?? ""] ?? "it didn't take the case"}`;
	}
}

/**
 * Says what a signal that attached was.
 *
 * @param context The entry, and what describing it reads.
 * @returns The words, such as "Scams signal, 92% confident, weight 100".
 */
async function attachedText({ data, lookups }: EntryContext): Promise<string> {
	const kind = readText(data, "kind");
	const confidence = typeof data.confidence === "number" ? data.confidence : null;
	const weight = typeof data.weight === "number" ? data.weight : null;

	return [
		`${kind ? await lookups.kindLabel(kind) : "A"} signal`,
		...(confidence === null ? [] : [`${Math.round(confidence * 100)}% confident`]),
		...(weight === null ? [] : [`weight ${weight}`])
	].join(", ");
}

/**
 * Says what a flow decided.
 *
 * @param context The entry, and what describing it reads.
 * @returns The words.
 */
function decidedText({ data, actionNames }: EntryContext): string {
	const named = (ids: unknown): string =>
		(Array.isArray(ids) ? ids : [])
			.flatMap(entry => {
				const id = typeof entry === "number" ? entry : readId(readData(entry), "id");
				const name = id === null ? undefined : actionNames.get(id);

				return name ? [name] : [];
			})
			.join(", ");
	const decided = named(data.actions);
	const approved = named(data.approved);
	const cancelled = readCount(data, "cancelled");

	return [
		decided ? `Decided: ${decided}` : "The flow's level was reached",
		...(approved ? [`approved: ${approved}`] : []),
		...(cancelled ? [`${cancelled} earlier proposals dropped`] : [])
	].join("; ");
}

/**
 * Says how an action, or undoing it, went.
 *
 * @param context The entry, and what describing it reads.
 * @returns The words, such as "Delete messages: done".
 */
function actionResultText({ event, data, actionNames }: EntryContext): string {
	const actionId = readId(data, "action_id");
	const name =
		(actionId === null ? undefined : actionNames.get(actionId)) ?? readText(data, "type");
	// An undo's entry holds how the undo went, and any other the action's own status.
	const isUndo = event.type === DetectionCaseEventType.ActionUndone;
	const status = readText(data, "status");
	const state = actionState({
		status: isUndo ? DetectionActionStatus.Succeeded : readActionStatus(status),
		undo_status: isUndo ? readUndoStatus(status) : null,
		error_code: readText(data, "error_code")
	});

	return `${name ?? "Action"}: ${state}`;
}

/**
 * Says where a case moved to, and why.
 *
 * @param status The case's new status.
 * @param reason Why it closed, as recorded.
 * @returns The words.
 */
function statusText(status: DetectionCaseStatus, reason: string | null): string {
	const closeReason = Object.values(DetectionCloseReason).find(value => value === reason);
	const why =
		closeReason && closeReason !== DetectionCloseReason.Reviewed
			? CLOSE_REASON_TEXT[closeReason]
			: null;

	return why ? `${STATUS_TEXT[status]}. ${why}` : STATUS_TEXT[status];
}

/**
 * Says what a moderator did from a case's alert.
 *
 * @param data The entry's data.
 * @returns The words.
 */
function moderatorText(data: Readonly<Record<string, unknown>>): string {
	const punishment = readText(data, "punishment");
	const errorCode = readText(data, "error_code");
	const skipped = [
		...(readNumber(data, "not_allowed")
			? [`${readNumber(data, "not_allowed")} not allowed`]
			: []),
		...(readNumber(data, "failed") ? [`${readNumber(data, "failed")} failed`] : []),
		...(errorCode ? [describeCode(errorCode)] : [])
	];
	const deleted = readCount(data, "message_ids");
	const place = data.through === "dashboard" ? "the dashboard" : "the alert";
	let words = punishment ? `Punished from ${place}: ${punishment}` : `Acted from ${place}`;

	if (data.action === "delete")
		words = `Deleted ${deleted} message${deleted === 1 ? "" : "s"} from ${place}`;
	if (data.action === OUTSIDE_DELETION)
		words = `${deleted} flagged message${deleted === 1 ? " was" : "s were"} deleted in Discord${OUTSIDE_DELETERS[readText(data, "source") ?? ""] ?? ""}`;

	return skipped.length ? `${words} (${skipped.join(", ")})` : words;
}

/**
 * Who deleted flagged messages in Discord, by how it was deleted. A moderator is shown as the
 * entry's actor instead.
 */
const OUTSIDE_DELETERS: Readonly<Record<string, string>> = {
	[MessageDeletionSource.Author]: " by its author or a bot",
	[MessageDeletionSource.Bot]: " by a bot",
	[MessageDeletionSource.Ban]: " by a ban"
};

/**
 * Reads an entry's data as an object.
 *
 * @param data The data.
 * @returns Its fields, or none.
 */
function readData(data: unknown): Readonly<Record<string, unknown>> {
	return typeof data === "object" && data !== null && !Array.isArray(data)
		? Object.fromEntries(Object.entries(data))
		: {};
}

/**
 * Reads a text field.
 *
 * @param data The data.
 * @param key The field.
 * @returns Its text, or null.
 */
function readText(data: Readonly<Record<string, unknown>>, key: string): string | null {
	const value = data[key];

	return typeof value === "string" ? value : null;
}

/**
 * Reads a record ID field.
 *
 * @param data The data.
 * @param key The field.
 * @returns The ID, or null.
 */
function readId(data: Readonly<Record<string, unknown>>, key: string): number | null {
	const value = data[key];

	return typeof value === "number" && Number.isInteger(value) ? value : null;
}

/**
 * Reads a number field.
 *
 * @param data The data.
 * @param key The field.
 * @returns Its number, or zero.
 */
function readNumber(data: Readonly<Record<string, unknown>>, key: string): number {
	const value = data[key];

	return typeof value === "number" ? value : 0;
}

/**
 * Counts a list field, or reads it as a count.
 *
 * @param data The data.
 * @param key The field.
 * @returns How many it holds.
 */
function readCount(data: Readonly<Record<string, unknown>>, key: string): number {
	const value = data[key];

	return Array.isArray(value) ? value.length : readNumber(data, key);
}

/**
 * Reads a gap's reason.
 *
 * @param data The data.
 * @returns The reason, or Failed when it can't be read.
 */
function readGapReason(data: Readonly<Record<string, unknown>>): DetectionGapReason {
	const reason = readText(data, "reason");

	return (
		Object.values(DetectionGapReason).find(value => value === reason) ??
		DetectionGapReason.Failed
	);
}

/**
 * Reads an action's status.
 *
 * @param status The recorded status.
 * @returns The status, or Failed when it can't be read.
 */
function readActionStatus(status: string | null): DetectionActionStatus {
	return (
		Object.values(DetectionActionStatus).find(value => value === status) ??
		DetectionActionStatus.Failed
	);
}

/**
 * Reads an undo's status.
 *
 * @param status The recorded status.
 * @returns The status, or Failed when it can't be read.
 */
function readUndoStatus(status: string | null): DetectionUndoStatus {
	return (
		Object.values(DetectionUndoStatus).find(value => value === status) ??
		DetectionUndoStatus.Failed
	);
}

/**
 * Checks whether a recorded source is one.
 *
 * @param source The recorded source.
 * @returns Whether it is.
 */
function isSource(source: string | null): source is SignalSource {
	return Object.values(SignalSource).some(value => value === source);
}

/**
 * Links a Discord message.
 *
 * @param guildId The server.
 * @param channelId The channel.
 * @param messageId The message.
 * @returns The link.
 */
export function messageURL(guildId: string, channelId: string, messageId: string): string {
	return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

/**
 * Says where a case moved, or where it came from.
 *
 * @param data The entry's details.
 * @returns The words.
 */
function movedText(data: Readonly<Record<string, unknown>>): string {
	const to = readText(data, "to_flow_name");

	return to
		? `Moved to ${quoteFlow(to)}`
		: `Moved here from ${quoteFlow(readText(data, "from_flow_name"))}`;
}

/**
 * Names a flow in quotes, or says another flow where its name isn't known.
 *
 * @param name The flow's name.
 * @returns The words.
 */
function quoteFlow(name: string | null): string {
	return name ? `"${name}"` : "another flow";
}

/**
 * What deciding a viewer's text reads.
 */
export interface CaseContentRules {
	/**
	 * Checks whether the viewer can read a channel's messages in Discord, as far as the bot can
	 * tell.
	 *
	 * @param channelId The channel.
	 * @returns Whether they can.
	 */
	canRead(channelId: string): Promise<boolean>;

	/** A closed case's content from before this is past what the server keeps. */
	readonly contentCutoff: Date;
}

/**
 * Answers a viewer who asks for a case's flagged text. Their age confirmation is read first, on
 * every call, so nothing of the case's content is read for someone without one. The caller has
 * already checked that they may open the server's moderation dashboard.
 *
 * @param database The database.
 * @param viewerId The viewer.
 * @param readCase Reads the case with its content, and the rules for this viewer.
 * @returns The text the viewer may be sent, that they haven't confirmed, or that there's no such
 * case.
 */
export async function answerCaseContent(
	database: Kysely<DB>,
	viewerId: string,
	readCase: () => Promise<{ detail: CaseDetail; rules: CaseContentRules } | null>
): Promise<DashboardCaseContent> {
	if (!(await readAgeConfirmation(database, viewerId))) return { status: "unconfirmed" };

	const found = await readCase();

	if (!found) return { status: "not_found" };

	return {
		status: "shown",
		signals: await readCaseContent(database, found.detail, found.rules)
	};
}

/**
 * Gets what the viewer is sent of each listed signal's text. Wherever it can't be told that the
 * viewer may see it, the text stays.
 *
 * @param database The database.
 * @param detail The case, read with its content.
 * @param rules The rules for this viewer.
 * @returns An entry for each listed signal with text to show or to account for. Only an entry
 * whose `hidden` is null holds text.
 */
async function readCaseContent(
	database: Kysely<DB>,
	detail: CaseDetail,
	rules: CaseContentRules
): Promise<DashboardSignalContent[]> {
	const listed = listedSignals(detail);
	const withheldMessages = await readWithheldMessages(database, detail.case.guild_id, listed);
	const isClosed = detail.case.status !== DetectionCaseStatus.Open;
	const readable = new Map<string, Promise<boolean>>();
	const canRead = (channelId: string): Promise<boolean> => {
		const known = readable.get(channelId) ?? rules.canRead(channelId);

		readable.set(channelId, known);

		return known;
	};
	const results: DashboardSignalContent[] = [];
	const lines = await readPluginLines(database, detail.case.guild_id, listed);

	for (const signal of listed) {
		const hidden = await hiddenReason(signal, {
			withheldMessages,
			canRead,
			isPastRetention: isClosed && signal.observed_at < rules.contentCutoff
		});
		const content = SignalTextContentSchema.safeParse(signal.content);
		const text = lines.get(signal.id)?.full ?? (content.success ? content.data.text : null);

		if (hidden) results.push({ id: signal.id, text: null, hidden });
		else if (text) results.push({ id: signal.id, text, hidden: null });
	}

	return results;
}

/**
 * Decides why a viewer isn't sent a signal's text, in the order the reasons take precedence.
 *
 * @param signal The signal.
 * @param checks What withholds text from everyone, and what this viewer can read.
 * @returns The reason, or null when the text may be sent or there's none to account for.
 */
async function hiddenReason(
	signal: CaseSignal,
	checks: {
		readonly withheldMessages: ReadonlySet<string>;
		canRead(channelId: string): Promise<boolean>;
		readonly isPastRetention: boolean;
	}
): Promise<DashboardSignalContent["hidden"]> {
	const isMessage = signal.subject_type === DetectionSubjectType.Message;

	// What was withheld stays so for everyone, whatever else is true of the viewer.
	if (isTextWithheld(signal.evidence)) return "withheld";
	if (isMessage && checks.withheldMessages.has(signal.subject_id)) return "withheld";
	if (!signal.hasContent && !signal.content_removed_at) return null;

	// A name or tag was posted in no channel, so confirming their age is what it takes.
	const isProfile = isProfileEvidence(signal.evidence);

	// A plugin's free text is about a member, and posted in no channel either.
	const isPlugin = signal.source === SignalSource.Plugin;

	// Other text with no channel can't be checked against what the viewer can read.
	if (
		!isProfile &&
		!isPlugin &&
		(!signal.channel_id || !(await checks.canRead(signal.channel_id)))
	)
		return "no_access";

	return signal.content_removed_at || checks.isPastRetention ? "removed" : null;
}

/**
 * Finds which of the signals' messages had text withheld by any signal about them, in this case or
 * another. What one signal's screen withheld is withheld from all of them.
 *
 * @param database The database.
 * @param guildId The server.
 * @param signals The signals.
 * @returns The messages whose text is withheld.
 */
async function readWithheldMessages(
	database: Kysely<DB>,
	guildId: string,
	signals: readonly CaseSignal[]
): Promise<ReadonlySet<string>> {
	const messageIds = [
		...new Set(
			signals
				.filter(signal => signal.subject_type === DetectionSubjectType.Message)
				.map(signal => signal.subject_id)
		)
	];

	if (!messageIds.length) return new Set();

	const rows = await database
		.selectFrom("DetectionSignal")
		.select(["subject_id", "evidence"])
		.where("guild_id", "=", guildId)
		.where("subject_type", "=", DetectionSubjectType.Message)
		.where("subject_id", "in", messageIds)
		.execute();

	return new Set(rows.filter(row => isTextWithheld(row.evidence)).map(row => row.subject_id));
}

/**
 * Checks whether a signal's screen withheld its text. Withheld images don't hide text.
 *
 * @param evidence The signal's evidence.
 * @returns Whether it did.
 */
function isTextWithheld(evidence: unknown): boolean {
	return typeof evidence === "object" && evidence !== null && "withheld" in evidence;
}
