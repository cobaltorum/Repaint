import { z } from "zod";

import type { DashboardAuditEntry } from "./Audit.js";
import type { DashboardPluginHealth } from "./Plugins.js";
import {
	DASHBOARD_CASE_SOURCES,
	type DashboardCaseList,
	type DashboardCaseStatus,
	type DashboardChannelName,
	type DashboardPerson,
	type DashboardQueueItem,
	type DashboardSourceMark
} from "./Cases.js";

/**
 * How many signals one page of the Live feed lists.
 */
export const LIVE_FEED_PAGE_SIZE = 50;

/**
 * A time, in milliseconds since 1970, or 0 for none.
 */
const Time = z.number().int().min(0).max(8_000_000_000_000);

/**
 * What of the Live page is asked for. Nothing in it holds content: a signal's text is shown only
 * on its case, behind the age confirmation.
 */
export const DashboardLiveQuery = z.object({
	/** Only signals from one source. */
	source: z.enum(DASHBOARD_CASE_SOURCES).optional(),

	/** Only signals about messages in one channel. */
	channelId: z
		.string()
		.regex(/^\d{17,20}$/)
		.optional(),

	/** The feed's page, from 1. */
	page: z.number().int().min(1).max(1_000),

	/** The newest second and minute the page already has, so only later ones are sent. */
	after: z.object({ second: Time, minute: Time })
});

/**
 * What of the Live page is asked for.
 */
export type DashboardLiveQuery = z.infer<typeof DashboardLiveQuery>;

/**
 * What Live counts. Messages are members' own, not bots' or webhooks'.
 */
export const LIVE_COUNTERS = ["messages", "scanned", "signals", "notChecked"] as const;

/**
 * Something Live counts.
 */
export type DashboardLiveCounter = (typeof LIVE_COUNTERS)[number];

/**
 * A count of each thing Live counts.
 */
export type DashboardLiveCounts = Readonly<Record<DashboardLiveCounter, number>>;

/**
 * One second's or minute's counts.
 */
export interface DashboardLivePoint {
	/** When it starts, in milliseconds since 1970. */
	readonly at: number;

	/** What was counted in it. */
	readonly counts: DashboardLiveCounts;
}

/**
 * Why OpenAI screens a server's messages before Jev reads them.
 */
export type DashboardGateReason = "rate_limited" | "queue_depth" | "queue_wait";

/**
 * How a server's content scanning stands. It holds only what's the server's own, or what holds
 * its scanning back: nothing says how busy other servers are.
 */
export type DashboardPipeline =
	/** AI Auto Moderation or content scanning is off. */
	| { readonly state: "off" }
	/** No custom signal or Filter bypass is on, so nothing is scanned. */
	| { readonly state: "no_flow" }
	/** This Repaint isn't set up to scan anywhere. */
	| { readonly state: "unconfigured" }
	| {
			readonly state: "on";

			/** How many messages wait to be scanned. */
			readonly waiting: number;

			/** How long the oldest has waited, in milliseconds. */
			readonly oldestWaitMs: number | null;

			/** Why OpenAI screens messages first, or null when it doesn't. */
			readonly gate: DashboardGateReason | null;

			/** Whether Jev has asked Repaint to wait before sending more. */
			readonly isPaused: boolean;

			/** How many scans the server used today, in UTC. */
			readonly scansToday: number;

			/** How many skipped messages are counted but no longer listed. */
			readonly unlisted: number;

			/** The plan's scans per day. */
			readonly scansPerDay: number;

			/** The plan's scans per minute. */
			readonly scansPerMinute: number;

			/** The AI input tokens the server used this month, in UTC. */
			readonly tokensThisMonth: number;

			/** How many scans used them. */
			readonly scansThisMonth: number;

			/** The plan's AI input tokens per month. */
			readonly tokensPerMonth: number;

			/** When the month's budget resets, as a Unix timestamp in seconds. */
			readonly budgetResetsAt: number;

			/** Whether flagged content can be screened, without which none of it is kept. */
			readonly isScreening: boolean;

			/** Whether images are checked, and why not. */
			readonly images:
				"checked" | "paused" | "never" | "no_alert_channel" | "alert_channel_paused";

			/** How long half, and nineteen in twenty, of recent scans took, in milliseconds. */
			readonly scanMs: { readonly p50: number | null; readonly p95: number | null };
	  };

/**
 * One signal in the feed.
 */
export interface DashboardLiveSignal {
	/** The signal's ID. */
	readonly id: number;

	/** When it was observed. */
	readonly at: number;

	/** The kind's name. */
	readonly label: string;

	/** Where it came from. */
	readonly mark: DashboardSourceMark;

	/** How sure its producer was, from 0 to 1. */
	readonly confidence: number;

	/** Whether a fallback model produced it. */
	readonly isFallback: boolean;

	/** The member it's about. */
	readonly member: DashboardPerson | null;

	/** The channel, named only where the viewer can see it. */
	readonly channel: DashboardChannelName | null;

	/** The case it counts towards, where it has one. */
	readonly case: { readonly id: number; readonly status: DashboardCaseStatus } | null;
}

/**
 * One channel on the Live page's board.
 */
export interface DashboardLiveChannel {
	/** The channel, named only where the viewer can see it. */
	readonly channel: DashboardChannelName;

	/** Members' messages in the last minute. */
	readonly messages1m: number;

	/** Messages scanned in the last 5 minutes. */
	readonly scanned5m: number;

	/** Signals in the last 5 minutes. */
	readonly signals5m: number;

	/** Signals in the last 15 minutes. */
	readonly signals15m: number;

	/** Whether its signals passed the server's hot thresholds. */
	readonly isHot: boolean;

	/** The share of its messages sampling scans, in percent, or null when it isn't sampled. */
	readonly sampledPercent: number | null;
}

/**
 * What the Live page shows.
 */
export interface DashboardLive {
	/** Whether AI Auto Moderation is on, without which nothing is counted. */
	readonly isOn: boolean;

	/** When counting started: the bot keeps nothing of the last minutes from before it. */
	readonly countingSince: number;

	/** What was counted in the last minute, or null while AI Auto Moderation is off. */
	readonly lastMinute: DashboardLiveCounts | null;

	/**
	 * The seconds and minutes after those asked from, or null when they can't be read, which
	 * doesn't mean nothing happened.
	 */
	readonly history: {
		readonly seconds: readonly DashboardLivePoint[];
		readonly minutes: readonly DashboardLivePoint[];
	} | null;

	/** How far back the server's plan keeps each. */
	readonly kept: { readonly secondMinutes: number; readonly minuteHours: number };

	/** The busiest channels, hot ones first. */
	readonly channels: readonly DashboardLiveChannel[];

	/** How content scanning stands. */
	readonly pipeline: DashboardPipeline;

	/** What's peaking now, the oldest first, in words. Holds nothing anyone wrote. */
	readonly peaks: readonly { readonly words: string; readonly startedAt: number }[];

	/** The newest signals. */
	readonly feed: {
		/** The page's signals, the newest first. */
		readonly signals: readonly DashboardLiveSignal[];

		/** The page, which is the last one when the one asked for is past it. */
		readonly page: number;

		/** How many signals a page lists. */
		readonly pageSize: number;

		/** How many signals match, within the reach. */
		readonly total: number;

		/** How many of the newest signals the plan lets the feed go back through. */
		readonly reach: number;
	};
}

/**
 * What the Overview shows: whether anything needs a moderator right now.
 */
export interface DashboardOverview {
	/** Whether AI Auto Moderation is on. */
	readonly isOn: boolean;

	/** When counting started. */
	readonly countingSince: number;

	/** What was counted in the last minute, or null while AI Auto Moderation is off. */
	readonly lastMinute: DashboardLiveCounts | null;

	/** How content scanning stands. */
	readonly pipeline: DashboardPipeline;

	/** How full each kind of waiting item's limit is. */
	readonly queue: DashboardCaseList["queue"];

	/** The first of what waits for review. */
	readonly waiting: readonly DashboardQueueItem[];

	/** How much waits in all. */
	readonly waitingTotal: number;

	/** The newest actions no person took. */
	readonly automatic: readonly DashboardAuditEntry[];

	/** How each plugin app with a kind turned on is doing. */
	readonly plugins: readonly DashboardPluginHealth[];
}
