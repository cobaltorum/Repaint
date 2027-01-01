import {
	DASHBOARD_QUEUE_KINDS,
	DASHBOARD_CASE_SORTS,
	DASHBOARD_CASE_SOURCES,
	DASHBOARD_CASE_STATUSES,
	DASHBOARD_AUDIT_ACTOR_TYPES,
	DASHBOARD_AUDIT_KINDS,
	LIVE_COUNTERS,
	MEMBER_SECTIONS,
	MODERATION_ACTION_LABELS,
	type DashboardCaseQuery,
	type DashboardCaseSource,
	type DashboardCaseStatus,
	type DashboardCaseSubject,
	type DashboardPerson,
	type DashboardQueueKind,
	type DashboardSourceMark,
	type DashboardAuditActorType,
	type DashboardAuditEntry,
	type DashboardAuditFilter,
	type DashboardAuditKind,
	type DashboardLiveCounter,
	type DashboardModerationAction,
	type DashboardModerationSource,
	type DashboardModerationStatistics,
	type DashboardMemberSection,
	type DashboardPipeline
} from "@repaint/dashboard-contracts";
import { useEffect, useRef, useState } from "react";

/**
 * The moderation dashboard's pages that list cases.
 */
export const CASE_VIEWS = ["queue", "cases"] as const;

/**
 * A moderation dashboard page that lists cases.
 */
export type CaseView = (typeof CASE_VIEWS)[number];

/**
 * What each case status is called. It matches the case's alert in Discord.
 */
export const STATUS_NAMES: Record<DashboardCaseStatus, string> = {
	Open: "Waiting for review",
	Confirmed: "Confirmed",
	Dismissed: "False positive",
	AutoResolved: "Handled automatically",
	Expired: "Expired"
};

/**
 * What each signal source is called.
 */
export const SOURCE_NAMES: Record<DashboardCaseSource, string> = {
	Content: "Content",
	Risk: "Risk",
	Report: "Member reports",
	Plugin: "Plugins"
};

/**
 * What the Queue's Show filter calls each kind.
 */
export const KIND_NAMES: Record<DashboardQueueKind, string> = {
	case: "Cases",
	report: "Member reports",
	ban_request: "Ban requests"
};

/**
 * What each order is called.
 */
export const SORT_NAMES: Record<DashboardCaseQuery["sort"], string> = {
	score: "Highest score",
	oldest: "Oldest first",
	newest: "Newest first"
};

/**
 * One day, in milliseconds.
 */
export const DAY_MS = 86_400_000;

/**
 * Which case, member report, or ban request a page shows in a dialog, as its address holds it.
 */
export interface OpenRecordSearch {
	/** The open case. */
	readonly case?: number;

	/** The open member report. */
	readonly report?: number;

	/** The open ban request. */
	readonly request?: number;
}

/**
 * Reads which case, member report, or ban request a page has open, keeping only what's valid.
 *
 * @param search The address's search parameters.
 * @returns The open record, if any.
 */
export function parseOpenRecordSearch(search: Record<string, unknown>): OpenRecordSearch {
	return {
		case: readRecordId(search.case),
		report: readRecordId(search.report),
		request: readRecordId(search.request)
	};
}

/**
 * The Queue's and Cases' filters, page, and open record, as the page's address holds them.
 */
export interface CaseSearch extends OpenRecordSearch {
	/** Only this kind, in the Queue. */
	readonly show?: DashboardQueueKind;

	/** Only this flow's cases. */
	readonly flow?: string;

	/** Only cases with a signal from this source. */
	readonly source?: DashboardCaseSource;

	/** Only cases that stand here. Cases only. */
	readonly status?: DashboardCaseStatus;

	/** Only cases about this member. Cases only. */
	readonly member?: string;

	/** The first day, in UTC, a listed case opened, as YYYY-MM-DD. Cases only. */
	readonly from?: string;

	/** The last day, in UTC, a listed case opened, as YYYY-MM-DD. Cases only. */
	readonly to?: string;

	/** The order. */
	readonly sort?: DashboardCaseQuery["sort"];

	/** The page, from 1. */
	readonly page?: number;
}

/**
 * Reads a case list's address, keeping only what's valid.
 *
 * @param search The address's search parameters.
 * @returns The filters, page, and open case.
 */
export function parseCaseSearch(search: Record<string, unknown>): CaseSearch {
	const text = (key: string, pattern: RegExp): string | undefined => {
		const value = search[key];

		return typeof value === "string" && pattern.test(value) ? value : undefined;
	};
	const oneOf = <Value extends string>(key: string, values: readonly Value[]) =>
		values.find(value => value === search[key]);
	const page = Number(search.page);

	return {
		show: oneOf("show", DASHBOARD_QUEUE_KINDS),
		flow: text("flow", /^.{1,64}$/),
		source: oneOf("source", DASHBOARD_CASE_SOURCES),
		status: oneOf("status", DASHBOARD_CASE_STATUSES),
		member: text("member", /^\d{17,20}$/),
		from: text("from", /^\d{4}-\d{2}-\d{2}$/),
		to: text("to", /^\d{4}-\d{2}-\d{2}$/),
		sort: oneOf("sort", DASHBOARD_CASE_SORTS),
		page: Number.isInteger(page) && page > 1 && page <= 100_000 ? page : undefined,
		...parseOpenRecordSearch(search)
	};
}

/**
 * Builds the question the bot is asked from a case list's address.
 *
 * @param view The page.
 * @param search Its filters and page.
 * @returns The query. The Queue leaves out the filters only Cases has.
 */
export function buildCaseQuery(view: CaseView, search: CaseSearch): DashboardCaseQuery {
	const isQueue = view === "queue";
	const from = isQueue ? undefined : parseDay(search.from);
	const to = isQueue ? undefined : parseDay(search.to);

	return {
		view: isQueue ? "queue" : "history",
		show: isQueue ? search.show : undefined,
		// Only cases have a flow and a source, so the filters go with them.
		flowId: isRecordShown(search) ? undefined : search.flow,
		source: isRecordShown(search) ? undefined : search.source,
		status: isQueue ? undefined : search.status,
		memberId: isQueue ? undefined : search.member,
		openedFrom: from,
		// The last day counts whole.
		openedBefore: to === undefined ? undefined : to + DAY_MS,
		sort: search.sort ?? (isQueue ? "score" : "newest"),
		page: search.page ?? 1
	};
}

/**
 * Checks whether the Queue shows only member reports or ban requests, which have no flow or source
 * to filter by.
 *
 * @param search The page's filters.
 * @returns Whether it does.
 */
export function isRecordShown(search: CaseSearch): boolean {
	return search.show === "report" || search.show === "ban_request";
}

/**
 * Names a person the way the dashboard does: their server name, with the username when it differs.
 *
 * @param person The person.
 * @returns The name, or their ID when Discord gave none.
 */
export function formatPerson(person: DashboardPerson): string {
	if (!person.name) return person.username ? `@${person.username}` : person.id;
	if (!person.username || person.username === person.name) return person.name;

	return `${person.name} (@${person.username})`;
}

/**
 * The Statistics page's choice of everything automatic, beside the moderators.
 */
export const AUTOMATIC_MODERATION = "automatic";

/**
 * Which moderation figures to show. A filter left out keeps everything.
 */
export interface ModerationFilter {
	/** A moderator's ID, or {@link AUTOMATIC_MODERATION}. */
	readonly moderator?: string;

	/** The one action. */
	readonly action?: DashboardModerationAction;

	/** How it came about. */
	readonly source?: DashboardModerationSource;
}

/**
 * Lays out what was done as a table: a row for each moderator, whichever way they acted, and a
 * column for each action someone took.
 *
 * @param entries The period's figures.
 * @param filter Which of them to show.
 * @returns The columns, and the rows by name.
 */
export function tabulateModeration(
	entries: readonly DashboardModerationStatistics[],
	filter: ModerationFilter
): {
	readonly actions: readonly DashboardModerationAction[];
	readonly rows: readonly {
		readonly key: string;
		readonly person: DashboardPerson | null;
		readonly counts: readonly number[];
	}[];
} {
	const shown = entries.filter(
		entry =>
			(!filter.source || entry.source === filter.source) &&
			(!filter.moderator ||
				(entry.person?.id ?? AUTOMATIC_MODERATION) === filter.moderator)
	);
	const actions = (Object.keys(MODERATION_ACTION_LABELS) as DashboardModerationAction[]).filter(
		action =>
			filter.action ? action === filter.action : shown.some(entry => entry.counts[action])
	);
	const rows = new Map<
		string,
		{ key: string; person: DashboardPerson | null; counts: number[] }
	>();

	for (const { person, counts } of shown) {
		const key = person?.id ?? AUTOMATIC_MODERATION;
		const row = rows.get(key) ?? { key, person, counts: actions.map(() => 0) };

		row.counts = actions.map((action, index) => row.counts[index]! + (counts[action] ?? 0));
		rows.set(key, row);
	}

	return {
		actions,
		// By name, since this is no ranking, with automatic actions last.
		rows: [...rows.values()]
			.filter(row => row.counts.some(Boolean))
			.sort((first, second) => {
				if (!first.person || !second.person) return first.person ? -1 : 1;

				return formatPerson(first.person).localeCompare(formatPerson(second.person));
			})
	};
}

/**
 * Names what a case is about.
 *
 * @param subject The subject.
 * @returns The description.
 */
export function formatSubject(subject: DashboardCaseSubject): string {
	if (subject.member) return formatPerson(subject.member);
	if (subject.type === "Channel")
		return formatChannel(subject.channel ?? { id: subject.id, name: null });

	return subject.type === "Server" ? "This server" : subject.id;
}

/**
 * Names a channel, as far as the viewer may know it.
 *
 * @param channel The channel.
 * @returns `#name`, or the end of its ID when the viewer can't see it.
 */
export function formatChannel(channel: {
	readonly id: string;
	readonly name: string | null;
}): string {
	return channel.name ? `#${channel.name}` : `Channel …${channel.id.slice(-4)}`;
}

/**
 * Names where a case's signals came from.
 *
 * @param marks The sources.
 * @returns Their names, joined.
 */
export function formatSources(marks: readonly DashboardSourceMark[]): string {
	return [...new Set(marks.map(mark => SOURCE_NAMES[mark.source]))].join(", ");
}

/**
 * Formats a time for the viewer's locale.
 *
 * @param time Milliseconds since 1970.
 * @returns The date and time.
 */
export function formatTime(time: number): string {
	return new Date(time).toLocaleString();
}

/**
 * Reads a UTC day.
 *
 * @param day The day, as YYYY-MM-DD.
 * @returns Its start in milliseconds since 1970, or undefined when there's none.
 */
export function parseDay(day: string | undefined): number | undefined {
	if (!day) return undefined;

	const time = Date.parse(`${day}T00:00:00Z`);

	return Number.isNaN(time) ? undefined : time;
}

/**
 * The audit log's filters and page, as the page's address holds them.
 */
export interface AuditSearch extends OpenRecordSearch {
	/** Only entries of this kind. */
	readonly kind?: DashboardAuditKind;

	/** Only what this kind of actor did. */
	readonly by?: DashboardAuditActorType;

	/** Only what this moderator did. */
	readonly moderator?: string;

	/** Only what was done to this member. */
	readonly member?: string;

	/** The first day, in UTC, of a listed entry, as YYYY-MM-DD. */
	readonly from?: string;

	/** The last day, in UTC, of a listed entry, as YYYY-MM-DD. */
	readonly to?: string;

	/** The page, from 1. */
	readonly page?: number;
}

/**
 * What the Who filter calls each kind of actor.
 */
export const ACTOR_FILTER_NAMES: Record<DashboardAuditActorType, string> = {
	Moderator: "Moderators",
	Flow: "AI Auto Moderation",
	Automod: "Automod",
	Threshold: "Punishment thresholds",
	JoinProtection: "Join protection",
	Repaint: "Repaint"
};

/**
 * Where an entry's record opens, by its type.
 */
export const RECORD_LINKS = {
	case: { key: "case", label: "View case" },
	report: { key: "report", label: "View report" },
	ban_request: { key: "request", label: "View ban request" }
} as const;

/**
 * Reads the audit log's address, keeping only what's valid.
 *
 * @param search The address's search parameters.
 * @returns The filters and page.
 */
export function parseAuditSearch(search: Record<string, unknown>): AuditSearch {
	const text = (key: string, pattern: RegExp): string | undefined => {
		const value = search[key];

		return typeof value === "string" && pattern.test(value) ? value : undefined;
	};
	const page = Number(search.page);

	return {
		kind: DASHBOARD_AUDIT_KINDS.find(kind => kind === search.kind),
		by: DASHBOARD_AUDIT_ACTOR_TYPES.find(type => type === search.by),
		moderator: text("moderator", /^\d{17,20}$/),
		member: text("member", /^\d{17,20}$/),
		from: text("from", /^\d{4}-\d{2}-\d{2}$/),
		to: text("to", /^\d{4}-\d{2}-\d{2}$/),
		page: Number.isInteger(page) && page > 1 && page <= 100_000 ? page : undefined,
		...parseOpenRecordSearch(search)
	};
}

/**
 * The Evidence page's filters and page, as the page's address holds them.
 */
export interface EvidenceSearch {
	/** Only evidence on infractions given to this member. */
	readonly member?: string;

	/** Only evidence this moderator added. */
	readonly moderator?: string;

	/** Only this infraction's evidence. */
	readonly infraction?: number;

	/** The page, from 1. */
	readonly page?: number;
}

/**
 * Reads the Evidence page's address, keeping only what's valid.
 *
 * @param search The address's search parameters.
 * @returns The filters and page.
 */
export function parseEvidenceSearch(search: Record<string, unknown>): EvidenceSearch {
	const id = (key: string): string | undefined => {
		const value = search[key];

		return typeof value === "string" && /^\d{17,20}$/.test(value) ? value : undefined;
	};
	const page = Number(search.page);

	return {
		member: id("member"),
		moderator: id("moderator"),
		infraction: readRecordId(search.infraction),
		page: Number.isInteger(page) && page > 1 && page <= 100_000 ? page : undefined
	};
}

/**
 * Builds the filter the bot is asked with from the audit log's address.
 *
 * @param search The filters.
 * @returns The filter.
 */
export function buildAuditFilter(search: AuditSearch): DashboardAuditFilter {
	const to = parseDay(search.to);

	return {
		kind: search.kind,
		// Only a moderator is a person, so naming one picks moderators.
		actorType: search.moderator ? undefined : search.by,
		moderatorId: search.moderator,
		memberId: search.member,
		from: parseDay(search.from),
		// The last day counts whole.
		before: to === undefined ? undefined : to + DAY_MS
	};
}

/**
 * Names who or what took an entry's action.
 *
 * @param entry The entry.
 * @returns The name.
 */
export function formatActor({ actor }: DashboardAuditEntry): string {
	switch (actor.type) {
		case "Moderator": {
			const person = actor.person ? formatPerson(actor.person) : "A moderator";

			// A custom command's run keeps the command's name.
			return actor.name ? `${person}, with the ${actor.name} command` : person;
		}
		case "Flow":
			return actor.name ? `AI Auto Moderation's ${actor.name} flow` : "AI Auto Moderation";
		case "Automod":
			return actor.name ? `Automod's ${actor.name} rule` : "Automod";
		case "Threshold":
			return "A punishment threshold";
		case "JoinProtection":
			return "Join protection";
		case "Repaint":
			return "Repaint";
	}
}

/**
 * Lists what an entry says beyond its action and who took it: the member, the channel, how many,
 * and until when.
 *
 * @param entry The entry.
 * @returns The parts, in order.
 */
export function describeAuditDetails(entry: DashboardAuditEntry): string[] {
	const parts: string[] = [`By ${formatActor(entry)}`];

	if (entry.target) parts.push(`Member: ${formatPerson(entry.target)}`);
	if (entry.channel) parts.push(`In ${formatChannel(entry.channel)}`);
	if (entry.count !== null) parts.push(formatCount(entry));
	if (entry.until !== null) parts.push(`Until ${formatTime(entry.until)}`);

	return parts;
}

/**
 * Says how many things an entry covered, in its action's terms.
 *
 * @param entry The entry, with a count.
 * @returns The count.
 */
function formatCount({ action, count }: DashboardAuditEntry): string {
	const amount = count ?? 0;
	const noun =
		action === "lockdown_started" || action === "lockdown_ended"
			? "channel"
			: action === "infractions_cleared"
				? "record"
				: "message";

	return `${amount} ${noun}${amount === 1 ? "" : "s"}`;
}

/**
 * How far back the activity chart can go.
 */
export const LIVE_RANGES = ["5m", "1h", "24h"] as const;

/**
 * How far back the activity chart goes.
 */
export type LiveRange = (typeof LIVE_RANGES)[number];

/**
 * Each range's name, length, and how long each of its bars covers.
 */
export const RANGE_INFO: Record<
	LiveRange,
	{ readonly label: string; readonly windowMs: number; readonly stepMs: number }
> = {
	"5m": { label: "Last 5 minutes, by second", windowMs: 5 * 60_000, stepMs: 1_000 },
	"1h": { label: "Last hour, by minute", windowMs: 60 * 60_000, stepMs: 60_000 },
	"24h": { label: "Last 24 hours, by minute", windowMs: 24 * 60 * 60_000, stepMs: 60_000 }
};

/**
 * The Live page's choices, as its address holds them.
 */
export interface LiveSearch extends OpenRecordSearch {
	/** Only signals from one source. */
	readonly source?: DashboardCaseSource;

	/** Only signals about one channel. */
	readonly channel?: string;

	/** The feed's page, from 1. */
	readonly page?: number;

	/** How far back the chart goes. */
	readonly range?: LiveRange;

	/** What the chart draws. */
	readonly show?: DashboardLiveCounter;
}

/**
 * Reads the Live page's address, keeping only what's valid.
 *
 * @param search The address's search parameters.
 * @returns The choices.
 */
export function parseLiveSearch(search: Record<string, unknown>): LiveSearch {
	const page = Number(search.page);
	const channel = search.channel;

	return {
		source: DASHBOARD_CASE_SOURCES.find(source => source === search.source),
		channel: typeof channel === "string" && /^\d{17,20}$/.test(channel) ? channel : undefined,
		page: Number.isInteger(page) && page > 1 && page <= 1_000 ? page : undefined,
		range: LIVE_RANGES.find(range => range === search.range),
		show: LIVE_COUNTERS.find(counter => counter === search.show),
		...parseOpenRecordSearch(search)
	};
}

/**
 * What the Members page's address holds: the member, their open section and its page, and the
 * case opened over it.
 */
export interface MemberSearch {
	/** The member. */
	readonly member?: string;

	/** The open section. */
	readonly section?: DashboardMemberSection;

	/** The section's page, past the first. */
	readonly page?: number;

	/** The case opened over the page. */
	readonly case?: number;
}

/**
 * Reads the Members page's address.
 *
 * @param raw The address's search.
 * @returns What it holds that's valid.
 */
export function parseMemberSearch(raw: Record<string, unknown>): MemberSearch {
	const page = Number(raw.page);
	const search: MemberSearch = {
		member: readId(raw.member),
		section: MEMBER_SECTIONS.find(section => section === raw.section),
		page: Number.isInteger(page) && page > 1 && page <= 100_000 ? page : undefined,
		case: readRecordId(raw.case)
	};

	return Object.fromEntries(Object.entries(search).filter(([, value]) => value !== undefined));
}

/**
 * Reads an ID from the address. The router reads digits as a number, which would round an ID, so
 * only text is taken.
 *
 * @param value The value.
 * @returns The ID, or undefined.
 */
function readId(value: unknown): string | undefined {
	return typeof value === "string" && /^\d{1,20}$/.test(value) ? value : undefined;
}

/**
 * Reads a case's, report's, request's, or infraction's ID from the address. The router reads
 * digits as a number, and an address typed by hand may still hold them as text.
 *
 * @param value The value.
 * @returns The ID, or undefined.
 */
export function readRecordId(value: unknown): number | undefined {
	const id = typeof value === "string" && /^\d{1,10}$/.test(value) ? Number(value) : value;

	return typeof id === "number" && Number.isInteger(id) && id >= 1 && id <= 2_147_483_647
		? id
		: undefined;
}

/**
 * Checks whether a key press belongs to whatever has focus, such as typing in a field.
 *
 * @param event The key press.
 * @returns Whether a shortcut should leave it alone.
 */
function isTyping(event: KeyboardEvent): boolean {
	const target = event.target;

	if (!(target instanceof HTMLElement)) return false;

	return (
		target.isContentEditable ||
		target instanceof HTMLInputElement ||
		target instanceof HTMLTextAreaElement ||
		target instanceof HTMLSelectElement ||
		target.closest("[role='listbox'], [role='menu']") !== null
	);
}

/**
 * Listens for single-key shortcuts while a page is open. A key does nothing while typing, with a
 * modifier held, or while more dialogs are open than the shortcut allows, so no key alone ever
 * acts inside a dialog it doesn't belong to.
 *
 * @param handlers What each lowercase key does.
 * @param openDialogs How many open dialogs the shortcuts work under: 0 for a page, 1 for the
 * dialog they belong to.
 */
export function useShortcuts(
	handlers: Readonly<Record<string, () => void>>,
	openDialogs: number
): void {
	const current = useRef(handlers);

	current.current = handlers;

	useEffect(() => {
		const listen = (event: KeyboardEvent) => {
			if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
			if (isTyping(event)) return;
			if (
				document.querySelectorAll(
					"[role='dialog'][data-state='open'], [role='alertdialog'][data-state='open']"
				).length > openDialogs
			)
				return;

			const handler = current.current[event.key.toLowerCase()];

			if (!handler) return;

			event.preventDefault();
			handler();
		};

		window.addEventListener("keydown", listen);
		return () => window.removeEventListener("keydown", listen);
	}, [openDialogs]);
}

/**
 * What each Live counter is called.
 */
export const COUNTER_NAMES: Record<DashboardLiveCounter, string> = {
	messages: "Messages",
	scanned: "Scanned",
	signals: "Signals",
	notChecked: "Not checked"
};

/**
 * What each Live counter says about itself.
 */
export const COUNTER_HINTS: Record<DashboardLiveCounter, string> = {
	messages: "Members' messages, not bots' or webhooks'.",
	scanned: "Messages content scanning read.",
	signals: "Signals stored, from any source.",
	notChecked: "Messages a check couldn't run on, such as when the plan's scans ran out."
};

/**
 * What each state of image checking says.
 */
// Nothing is said when images are checked as usual; only what holds them back.
const IMAGE_LINES: Record<Extract<DashboardPipeline, { state: "on" }>["images"], string | null> = {
	checked: null,
	paused: "Images aren't checked for a while, since Jev refused some.",
	never: "This Repaint doesn't check images.",
	no_alert_channel: "Images aren't checked without an alert channel.",
	alert_channel_paused: "Images aren't checked until the alert channel works again."
};

/**
 * Says how long something took or has waited.
 *
 * @param ms The time, in milliseconds.
 * @returns The time in words.
 */
export function formatDuration(ms: number): string {
	if (ms < 1_000) return `${Math.round(ms)} ms`;
	if (ms < 60_000) return `${(ms / 1_000).toFixed(ms < 10_000 ? 1 : 0)} s`;

	return `${Math.round(ms / 60_000)} min`;
}

/**
 * Says how a server's content scanning stands.
 *
 * @param pipeline How it stands.
 * @returns A headline and the lines under it, each a sentence.
 */
export function describePipeline(pipeline: DashboardPipeline): {
	readonly headline: string;
	readonly lines: readonly string[];
	readonly isWorking: boolean;
} {
	switch (pipeline.state) {
		case "off":
			return {
				headline: "Content scanning is off.",
				lines: ["Turn it on in Auto Moderation › AI Auto Moderation."],
				isWorking: false
			};
		case "unconfigured":
			return {
				headline: "This Repaint isn't set up to scan content.",
				lines: ["Whoever runs it needs to add Jev's API key."],
				isWorking: false
			};
		case "no_flow":
			return {
				headline: "Nothing is scanned.",
				lines: ["Content scanning is on, but no custom signal or Filter bypass is."],
				isWorking: false
			};
		case "on":
			return {
				headline:
					pipeline.waiting === 0
						? "Scanning keeps up."
						: `${pipeline.waiting} ${pipeline.waiting === 1 ? "message waits" : "messages wait"} to be scanned${pipeline.oldestWaitMs === null ? "" : `, the oldest for ${formatDuration(pipeline.oldestWaitMs)}`}.`,
				lines: pipelineLines(pipeline),
				isWorking: true
			};
	}
}

/**
 * Names a signal's source.
 *
 * @param source The source.
 * @returns Its name.
 */
export function formatSource(source: DashboardCaseSource): string {
	return SOURCE_NAMES[source];
}

/**
 * Says how much of this month's AI budget is used, and roughly how many scans are left at the
 * server's own average cost a scan.
 *
 * @param pipeline Scanning that's on.
 * @returns The sentence.
 */
export function budgetLine(
	pipeline: Pick<
		Extract<DashboardPipeline, { state: "on" }>,
		"tokensThisMonth" | "scansThisMonth" | "tokensPerMonth" | "budgetResetsAt"
	>
): string {
	const resets = new Date(pipeline.budgetResetsAt * 1_000).toLocaleDateString("en-US", {
		month: "long",
		day: "numeric",
		timeZone: "UTC"
	});
	const left = Math.max(0, pipeline.tokensPerMonth - pipeline.tokensThisMonth);

	if (left === 0)
		return `This month's AI budget is used up, so AI scanning is paused until ${resets}. Automod keeps working.`;

	const used = Math.floor((pipeline.tokensThisMonth / pipeline.tokensPerMonth) * 100);
	const perScan = pipeline.scansThisMonth
		? pipeline.tokensThisMonth / pipeline.scansThisMonth
		: 0;
	const scansLeft = perScan
		? ` About ${Math.floor(left / perScan).toLocaleString("en-US")} scans left at this month's rate.`
		: "";

	return `${used}% of this month's AI budget used, resetting ${resets}.${scansLeft}`;
}

/**
 * Lists what holds scanning back, and what it can check.
 *
 * @param pipeline Scanning that's on.
 * @returns The lines, each a sentence.
 */
function pipelineLines(pipeline: Extract<DashboardPipeline, { state: "on" }>): string[] {
	const lines = [
		budgetLine(pipeline),
		`${pipeline.scansToday.toLocaleString("en-US")} of ${pipeline.scansPerDay.toLocaleString("en-US")} scans used today (UTC), at most ${pipeline.scansPerMinute} a minute.`
	];

	if (pipeline.unlisted)
		lines.push(
			`${pipeline.unlisted.toLocaleString("en-US")} skipped messages are counted but no longer listed, since their lists outgrew their share of storage.`
		);
	if (pipeline.isPaused) lines.push("Jev asked Repaint to wait, so scans are paused for now.");
	if (pipeline.gate === "rate_limited")
		lines.push("OpenAI checks messages first while Jev limits Repaint's requests.");
	if (pipeline.gate === "queue_depth" || pipeline.gate === "queue_wait")
		lines.push("OpenAI checks messages first, since scanning fell behind.");
	if (!pipeline.isScreening)
		lines.push("OpenAI isn't set up, so flagged content can't be kept with its signal.");

	const images = IMAGE_LINES[pipeline.images];

	if (images) lines.push(images);

	if (pipeline.scanMs.p50 !== null)
		lines.push(
			`Scans take about ${formatDuration(pipeline.scanMs.p50)}${pipeline.scanMs.p95 === null ? "" : `, and nineteen in twenty under ${formatDuration(pipeline.scanMs.p95)}`}.`
		);

	return lines;
}

/**
 * What a polled read holds now.
 */
export interface Polled<Value> {
	/** The newest value, or null before the first arrives. */
	readonly value: Value | null;

	/** Why the newest read failed, or null when it didn't. */
	readonly error: string | null;

	/** Whether a read is under way. */
	readonly isLoading: boolean;

	/** Reads again now. */
	readonly reload: () => void;
}

/**
 * Reads something now and again every so often while the page is visible. A read never starts
 * while another runs, and an answer to an older key is dropped.
 *
 * @param load Reads the value.
 * @param intervalMs How often to read, in milliseconds.
 * @param key What the read depends on. A new key reads at once and drops older answers.
 * @param failure What to say when a read fails without saying why.
 * @returns What the read holds now.
 */
export function usePolled<Value>(
	load: () => Promise<Value>,
	intervalMs: number,
	key: string,
	failure: string
): Polled<Value> {
	const [value, setValue] = useState<Value | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [isLoading, setLoading] = useState(true);
	const [reloads, setReloads] = useState(0);
	const loadRef = useRef(load);
	const isRunning = useRef(false);
	const generation = useRef(0);

	loadRef.current = load;

	useEffect(() => {
		const current = ++generation.current;
		const read = () => {
			if (isRunning.current && current === generation.current) return;

			isRunning.current = true;
			setLoading(true);
			loadRef
				.current()
				.then(result => {
					if (current !== generation.current) return;
					setValue(result);
					setError(null);
				})
				.catch((failed: unknown) => {
					if (current === generation.current)
						setError(failed instanceof Error ? failed.message : failure);
				})
				.finally(() => {
					if (current !== generation.current) return;
					isRunning.current = false;
					setLoading(false);
				});
		};

		isRunning.current = false;
		read();

		const timer = setInterval(() => {
			if (document.visibilityState === "visible") read();
		}, intervalMs);

		return () => clearInterval(timer);
	}, [key, reloads, intervalMs]);

	return { value, error, isLoading, reload: () => setReloads(count => count + 1) };
}
