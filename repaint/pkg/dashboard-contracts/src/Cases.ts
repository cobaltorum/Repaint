import { z } from "zod";

/**
 * A Discord ID.
 */
const Snowflake = z.string().regex(/^\d{17,20}$/);

/**
 * A time, in milliseconds since 1970, that the database can hold.
 */
const Time = z.number().int().min(0).max(8_000_000_000_000);

/**
 * Where a signal came from.
 */
export const DASHBOARD_CASE_SOURCES = ["Content", "Risk", "Report", "Plugin"] as const;

/**
 * Where a case can stand.
 */
export const DASHBOARD_CASE_STATUSES = [
	"Open",
	"Confirmed",
	"Dismissed",
	"AutoResolved",
	"Expired"
] as const;

/**
 * What waits in the Queue: cases, member reports, and ban requests.
 */
export const DASHBOARD_QUEUE_KINDS = ["case", "report", "ban_request"] as const;

/**
 * Something that waits in the Queue.
 */
export type DashboardQueueKind = (typeof DASHBOARD_QUEUE_KINDS)[number];

/**
 * The orders cases can be listed in.
 */
export const DASHBOARD_CASE_SORTS = ["score", "oldest", "newest"] as const;

/**
 * Which of a server's cases to list. None of what the Queue and Cases pages are told holds flagged
 * content: who may see that is decided for each viewer, apart from these.
 */
export const DashboardCaseQuery = z.object({
	/** The Queue holds what waits for a moderator, and history every case. */
	view: z.enum(["queue", "history"]),

	/** Narrows the Queue to one kind. History ignores it, since it holds only cases. */
	show: z.enum(DASHBOARD_QUEUE_KINDS).optional(),

	/** Only the cases of this flow. */
	flowId: z.string().min(1).max(64).optional(),

	/** Only cases with a signal from this source. */
	source: z.enum(DASHBOARD_CASE_SOURCES).optional(),

	/** Only cases that stand here. The Queue ignores it, since its cases are all open. */
	status: z.enum(DASHBOARD_CASE_STATUSES).optional(),

	/** Only cases about this member, or their messages. */
	memberId: Snowflake.optional(),

	/** The earliest time a listed case opened. */
	openedFrom: Time.optional(),

	/** Listed cases opened before this. */
	openedBefore: Time.optional(),

	/** The order. */
	sort: z.enum(DASHBOARD_CASE_SORTS),

	/** The page, from 1. */
	page: z.number().int().min(1).max(100_000)
});

/**
 * Which of a server's cases to list.
 */
export type DashboardCaseQuery = z.infer<typeof DashboardCaseQuery>;

/**
 * Where a signal came from.
 */
export type DashboardCaseSource = (typeof DASHBOARD_CASE_SOURCES)[number];

/**
 * Where a case stands.
 */
export type DashboardCaseStatus = (typeof DASHBOARD_CASE_STATUSES)[number];

/**
 * A member or former member.
 */
export interface DashboardPerson {
	/** Their Discord ID. */
	readonly id: string;

	/** The name the server shows, or null when Discord couldn't give it. */
	readonly name: string | null;

	/** Their username, or null when Discord couldn't give it. */
	readonly username: string | null;
}

/**
 * A channel, named only for a viewer who can see it in Discord.
 */
export interface DashboardChannelName {
	/** The channel's ID. */
	readonly id: string;

	/** Its name, or null unless the viewer can see the channel. */
	readonly name: string | null;
}

/**
 * Where a signal came from, with the app's ID for a plugin.
 */
export interface DashboardSourceMark {
	/** The source. */
	readonly source: DashboardCaseSource;

	/** The plugin app's ID, or null for any other source. */
	readonly app: string | null;
}

/**
 * What a case is about.
 */
export interface DashboardCaseSubject {
	/** What kind of subject it is. */
	readonly type: "Member" | "Message" | "Channel" | "Server";

	/** The subject's ID. */
	readonly id: string;

	/** The member the case is about, or whose message it's about. */
	readonly member: DashboardPerson | null;

	/** The channel, for a case about one. */
	readonly channel: DashboardChannelName | null;
}

/**
 * One row of a case list. Times are in milliseconds since 1970.
 */
export interface DashboardCaseSummary {
	/** The case's ID. */
	readonly id: string;

	/** The name its flow had when the case last changed. */
	readonly flowName: string;

	/** Where it stands. */
	readonly status: DashboardCaseStatus;

	/** Its score. */
	readonly score: number;

	/** The alert band of the score. */
	readonly band: number;

	/** The sources of its signals. */
	readonly sources: readonly DashboardSourceMark[];

	/** What it's about. */
	readonly subject: DashboardCaseSubject;

	/** When it opened. */
	readonly openedAt: number;

	/** When it last changed. */
	readonly updatedAt: number;

	/** When it closed, or null while it's open. */
	readonly closedAt: number | null;

	/** Whether a flow's step escalated it, so it waits for a moderator. */
	readonly isEscalated: boolean;
}

/**
 * A member report waiting for review, as a list shows it. It holds nothing anyone wrote.
 */
export interface DashboardReportSummary {
	/** Marks a report. */
	readonly kind: "report";

	/** The report's ID. */
	readonly id: string;

	/** Who wrote the reported message. */
	readonly member: DashboardPerson;

	/** Where it was posted. */
	readonly channel: DashboardChannelName;

	/** How many people reported it. */
	readonly reporters: number;

	/** Whether the message is known to be deleted. */
	readonly isMessageDeleted: boolean;

	/** When it was first reported. */
	readonly openedAt: number;
}

/**
 * A ban request waiting for review, as a list shows it.
 */
export interface DashboardBanRequestSummary {
	/** Marks a ban request. */
	readonly kind: "ban_request";

	/** The request's ID. */
	readonly id: string;

	/** Whom it asks to ban. */
	readonly member: DashboardPerson;

	/** Who asked. */
	readonly requestedBy: DashboardPerson;

	/** When they asked. */
	readonly openedAt: number;
}

/**
 * One row of the Queue or of Cases.
 */
export type DashboardQueueItem =
	| (DashboardCaseSummary & { readonly kind: "case" })
	| DashboardReportSummary
	| DashboardBanRequestSummary;

/**
 * How many of one kind wait, and the most the server's plan allows.
 */
export interface DashboardQueueFill {
	/** How many wait. */
	readonly open: number;

	/** The plan's limit. */
	readonly limit: number;
}

/**
 * One page of the Queue or of Cases.
 */
export interface DashboardCaseList {
	/** The rows on the page. */
	readonly items: readonly DashboardQueueItem[];

	/** How many cases match, over every page. */
	readonly total: number;

	/** The page, which is the last one when the one asked for is past it. */
	readonly page: number;

	/** How many cases a page lists. */
	readonly pageSize: number;

	/** The flows the server's cases came from, removed flows included. */
	readonly flows: readonly { readonly id: string; readonly name: string }[];

	/** How full each kind's own limit is. */
	readonly queue: {
		readonly cases: DashboardQueueFill;
		readonly reports: DashboardQueueFill;
		readonly banRequests: DashboardQueueFill;
	};

	/** The flows something can be flagged to now. Empty while AI Auto Moderation is off. */
	readonly flagFlows: readonly { readonly id: string; readonly name: string }[];
}

/**
 * Where a member report can stand.
 */
export type DashboardReportStatus =
	"Pending" | "Resolved" | "Disregarded" | "AutoResolved" | "AutoDisregarded";

/**
 * A message a report is about, without anything it says.
 */
export interface DashboardReportedMessage {
	/** The reported message, or the one it replied to. */
	readonly which: "original" | "reference";

	/** Its link in Discord. */
	readonly url: string;

	/** Where it was posted. */
	readonly channel: DashboardChannelName;

	/** Who wrote it, when known. */
	readonly author: DashboardPerson | null;

	/** When it was posted, when known. */
	readonly postedAt: number | null;

	/** What became of it, when it's known to be deleted. */
	readonly deletion: { readonly text: string; readonly by: DashboardPerson | null } | null;

	/** How many attachments it had. None is ever sent to the dashboard. */
	readonly attachments: number;

	/** When it was last edited while the report waited. */
	readonly editedAt: number | null;
}

/**
 * Everything the report view shows, apart from what the messages and the reporter say.
 */
export interface DashboardReportDetail {
	/** The report's ID. */
	readonly id: string;

	/** Where it stands. */
	readonly status: DashboardReportStatus;

	/** The reported message first, then the one it replied to. */
	readonly messages: readonly DashboardReportedMessage[];

	/** The first to report it, then the others in order. */
	readonly reporters: readonly DashboardPerson[];

	/** How many more people reported it than are listed. */
	readonly omittedReporters: number;

	/** When it was first reported. */
	readonly reportedAt: number;

	/** When it's disregarded if nobody reviews it, while it waits. */
	readonly autoDisregardAt: number | null;

	/** Who closed it and when, once it's closed. */
	readonly closed: { readonly by: DashboardPerson | null; readonly at: number } | null;

	/** Its review message in Discord. */
	readonly reviewUrl: string | null;

	/** Whether the viewer is one of the report's reviewers, while it waits. */
	readonly canReview: boolean;

	/** The punishments, as the viewer may give them to its author now, when they may review. */
	readonly punishments: readonly DashboardPunishmentChoice[];
}

/**
 * What a viewer is sent of one reported message.
 */
export interface DashboardReportedText {
	/** The reported message, or the one it replied to. */
	readonly which: "original" | "reference";

	/** What it said when it was reported, only where nothing hides it. */
	readonly text: string | null;

	/** What it said after its latest edit, only where nothing hides it. */
	readonly editedText: string | null;

	/**
	 * Why its text isn't sent: AI Auto Moderation withheld it from everyone, or the viewer can't
	 * read where it was posted.
	 */
	readonly hidden: "withheld" | "no_access" | null;
}

/**
 * A waiting report's text, or why there's none.
 */
export type DashboardReportContent =
	| { readonly status: "unconfirmed" | "not_found" | "closed" }
	| {
			readonly status: "shown";

			/** Each of its messages. */
			readonly messages: readonly DashboardReportedText[];

			/** Why it was reported, only where the reported message's text is shown. */
			readonly reason: string | null;
	  };

/**
 * Where a ban request can stand.
 */
export type DashboardBanRequestStatus =
	"Pending" | "Accepted" | "Denied" | "Disregarded" | "Resolved";

/**
 * Everything the ban request view shows.
 */
export interface DashboardBanRequestDetail {
	/** The request's ID. */
	readonly id: string;

	/** Where it stands. */
	readonly status: DashboardBanRequestStatus;

	/** Whom it asks to ban. */
	readonly member: DashboardPerson;

	/** Who asked. */
	readonly requestedBy: DashboardPerson;

	/** Why they asked: a staff member's own words, shown to every moderator. */
	readonly reason: string | null;

	/** When they asked. */
	readonly requestedAt: number;

	/** When the ban it asks for would end, or null for a permanent one. */
	readonly banEndsAt: number | null;

	/** Whether Repaint timed the member out while the request waits. */
	readonly isTimedOut: boolean;

	/** Who closed it, when, and what they said, once it's closed. */
	readonly closed: {
		readonly by: DashboardPerson | null;
		readonly at: number;
		readonly reason: string | null;
	} | null;

	/** Its review message in Discord, as the review channel is set now. */
	readonly reviewUrl: string | null;

	/** Whether the viewer is one of the ban request reviewers, while it waits. */
	readonly canReview: boolean;
}

/**
 * Who or what did something to a case.
 */
export interface DashboardCaseActor {
	/** What kind of actor it was. */
	readonly type: "Moderator" | "Flow" | "Plugin" | "System";

	/** The moderator, for a moderator. */
	readonly person: DashboardPerson | null;

	/** The actor's name, where it isn't a person. */
	readonly label: string;
}

/**
 * A signal attached to a case.
 */
export interface DashboardCaseSignal {
	/** The signal's ID. */
	readonly id: string;

	/** The name the server knows its kind by. */
	readonly label: string;

	/** Where it came from. */
	readonly mark: DashboardSourceMark;

	/** How confident it is, from 0 to 1. */
	readonly confidence: number;

	/** Whether a fallback model produced it. */
	readonly isFallback: boolean;

	/** What it added to the score when it attached. */
	readonly weight: number;

	/** Whether it still counts toward the score. */
	readonly isCounted: boolean;

	/** When what it's about happened. */
	readonly observedAt: number;

	/** When it stops counting. */
	readonly expiresAt: number;

	/** The message it's about, in Discord, for a signal about one. */
	readonly message: {
		/** The message's link. */
		readonly url: string;

		/** Its channel. */
		readonly channel: DashboardChannelName;
	} | null;

	/** What of its content is shown to nobody, and why, in words. */
	readonly withheld: readonly string[];

	/** Whether text is kept for it, which a viewer may be allowed to see. */
	readonly hasText: boolean;

	/** Whether it has images that passed their check, which the case's alert links. */
	readonly hasCheckedImages: boolean;

	/** A plugin signal's line, its free text hidden. */
	readonly line?: string;

	/**
	 * Who flagged it by hand, and why, for a moderator's flag. A reason about a message goes only
	 * to those who can read its channel.
	 */
	readonly flag?: {
		readonly by: DashboardPerson;
		readonly reason: string | null;
		readonly isReasonHidden: boolean;
	};

	/**
	 * The banned member a name resembles. Who it is goes only to those who may see the server's
	 * bans.
	 */
	readonly resembles?: { readonly member: DashboardPerson | null };

	/** What made sampling likelier to pick its message, in a sentence, or null. */
	readonly readFor: string | null;

	/** Which parts of a member's profile it was read from, in a sentence, or null. */
	readonly profile: string | null;
}

/**
 * What a viewer is sent of one signal's text.
 */
export interface DashboardSignalContent {
	/** The signal's ID. */
	readonly id: string;

	/** Its message's text, only where nothing hides it. */
	readonly text: string | null;

	/**
	 * Why its text isn't sent: it's withheld from everyone, the viewer can't read where it was
	 * posted, or it's no longer kept.
	 */
	readonly hidden: "withheld" | "no_access" | "removed" | null;
}

/**
 * A case's flagged text, that the viewer hasn't confirmed their age, or that there's no such case.
 */
export type DashboardCaseContent =
	| { readonly status: "unconfirmed" }
	| { readonly status: "shown"; readonly signals: readonly DashboardSignalContent[] }
	| { readonly status: "not_found" };

/**
 * One entry of a case's history.
 */
export interface DashboardCaseEntry {
	/** The entry's ID. */
	readonly id: string;

	/** When it happened. */
	readonly at: number;

	/** What happened, in words. */
	readonly text: string;

	/** Who or what did it. */
	readonly actor: DashboardCaseActor;

	/** The case's score after it. */
	readonly score: number;

	/** The source of the signal it's about, for a signal that attached. */
	readonly mark: DashboardSourceMark | null;
}

/**
 * Everything the case view shows. It holds no flagged content.
 */
export interface DashboardCaseDetail extends DashboardCaseSummary {
	/** Who closed it, once it's closed. */
	readonly closedBy: DashboardCaseActor | null;

	/** Why it closed, in words, once it's closed. */
	readonly closeReason: string | null;

	/** Its signals, the newest first. */
	readonly signals: readonly DashboardCaseSignal[];

	/** How many older signals aren't listed. */
	readonly omittedSignals: number;

	/** Its history, the oldest first. */
	readonly history: readonly DashboardCaseEntry[];

	/** How many older entries aren't listed. */
	readonly omittedEntries: number;

	/** What its flow proposed or did, in words. */
	readonly actions: readonly { readonly id: string; readonly text: string }[];

	/** What couldn't be checked, in words. */
	readonly notChecked: readonly string[];

	/** The case's alert in Discord, where it can be reviewed, or null without one. */
	readonly alertUrl: string | null;

	/** The accounts linked to the case's member, where the viewer can see where each came from. */
	readonly links: readonly DashboardAccountLink[];
}

/**
 * The punishments a moderator can give a case's member from the dashboard.
 */
export const DASHBOARD_CASE_PUNISHMENTS = ["Warn", "Mute", "Kick", "Ban"] as const;

/**
 * A punishment a moderator can give a case's member.
 */
export type DashboardCasePunishment = (typeof DASHBOARD_CASE_PUNISHMENTS)[number];

/**
 * The verdicts a case can be given.
 */
export const DASHBOARD_CASE_VERDICTS = ["confirm", "dismiss"] as const;

/**
 * What confirming would be from the dashboard: everything proposed, only the proposed deletions
 * since the viewer hasn't been shown all of the case, or nothing here since it has images.
 */
export type DashboardConfirmKind = "full" | "deletions_only" | "discord_only";

/**
 * One punishment, as the viewer may give it to a case's member now.
 */
export interface DashboardPunishmentChoice {
	/** The punishment. */
	readonly action: DashboardCasePunishment;

	/** Why they can't give it, or null when they can. */
	readonly blocked: string | null;

	/** Whether the server requires a reason for it. */
	readonly needsReason: boolean;

	/** Whether it takes a duration. */
	readonly takesDuration: boolean;

	/** The server's own duration for it, used when none is given. */
	readonly defaultDuration: string | null;
}

/**
 * What each thing the viewer can do to a case would do, with actions named in words.
 */
export type DashboardReviewPlan =
	| { readonly status: "not_found" | "closed" | "not_reviewer" }
	| {
			readonly status: "ready";

			/** What confirming would do. */
			readonly confirm: {
				/** Everything proposed, only the deletions, or nothing here. */
				readonly kind: DashboardConfirmKind;

				/** Why confirming would do less than everything, or null when it wouldn't. */
				readonly note: string | null;

				/** The proposed actions it would run. */
				readonly runs: readonly string[];

				/** The proposed actions it would drop. */
				readonly dropped: readonly string[];
			};

			/** What marking it a false positive would do. */
			readonly dismiss: {
				/** The completed actions it would undo. */
				readonly undoes: readonly string[];

				/** The waiting actions it would drop. */
				readonly cancels: readonly string[];
			};

			/** How many flagged messages the case has to delete. */
			readonly messages: number;

			/** The punishments, or none for a case with no member. */
			readonly punishments: readonly DashboardPunishmentChoice[];

			/** The flows the case can move to: running ones that gather cases as its flow does. */
			readonly moveTargets: readonly { readonly id: string; readonly name: string }[];
	  };

/**
 * How something the viewer asked for went.
 */
export interface DashboardReviewReply {
	/** Whether it was done, rather than refused or only partly done. */
	readonly done: boolean;

	/** What happened, or why it didn't, in plain words. */
	readonly message: string;
}

/**
 * One case a test of unsaved flows would have opened.
 */
export interface DashboardTestCase {
	/** Its flow's name. */
	readonly flowName: string;

	/** What it's about. */
	readonly subject: DashboardCaseSubject;

	/** The highest score it reached. */
	readonly peakScore: number;

	/** The highest level decided, or 0. */
	readonly levelScore: number;

	/** How it ended up. */
	readonly status: "waiting" | "acted" | "closed" | "moved" | "expired";

	/** Whether a step escalated it. */
	readonly isEscalated: boolean;

	/** Whether a condition couldn't be read for it. */
	readonly isUnread: boolean;

	/** What it would have done or proposed, in words. */
	readonly actions: readonly string[];
}

/**
 * What a test of unsaved flows found over the server's stored signals.
 */
export type DashboardFlowTest =
	| { readonly status: "invalid"; readonly problem: string }
	| {
			readonly status: "ran";

			/** How many signals were read. */
			readonly signals: number;

			/** How many days back they go. */
			readonly days: number;

			/** The highest scoring cases. */
			readonly cases: readonly DashboardTestCase[];

			/** How many cases opened, acted, and wait, and how many signals were left out. */
			readonly totals: {
				readonly cases: number;
				readonly acted: number;
				readonly waiting: number;
				readonly ignored: number;
				readonly routed: number;
				readonly refused: number;
			};
	  };

/**
 * An account linked to a case's member, as a viewer who can see where it came from reads it.
 */
export interface DashboardAccountLink {
	/** The link's ID. */
	readonly id: string;

	/** The other account. */
	readonly account: DashboardPerson;

	/** The pattern that linked them. */
	readonly pattern: string;

	/** Where the message naming them is. */
	readonly channel: DashboardChannelName;

	/** A link to that message. */
	readonly messageUrl: string;

	/** When they were linked, in milliseconds since 1970. */
	readonly linkedAt: number;

	/** Whether the account is banned, or null for a viewer who may not see the server's bans. */
	readonly isBanned: boolean | null;
}

/**
 * What testing an alt pattern against pasted text found.
 */
export type DashboardPatternTest =
	| { readonly status: "invalid"; readonly problem: string }
	| { readonly status: "no_match" }
	| { readonly status: "matched"; readonly accounts: readonly string[] };
