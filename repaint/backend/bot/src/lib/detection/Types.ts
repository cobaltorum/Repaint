import {
	DetectionConfig,
	DetectionFlow,
	SignalFacts,
	SignalKindRegistry,
	TierLimitKey,
	AccountSurface,
	jsonBytes
} from "@repaint/config";
import { DB, DetectionCaseStatus } from "@repaint/database";
import { Kysely } from "kysely";

/**
 * What detection works with. Detection never imports the bot's runtime: its database, clock, and
 * signal kinds are passed in, so the tests can run it against a database of their own.
 */
export interface DetectionDependencies {
	/** The database. */
	readonly database: Kysely<DB>;

	/** Repaint's own signal kinds. Each server adds its custom signals to them. */
	readonly kinds: SignalKindRegistry;

	/** Creates an ID that sorts after the ones created before it. */
	createId(): string;

	/** The current time. */
	now(): Date;

	/** Whether a server keeps daily totals. Without it, every server does. */
	keepsTotals?(guildId: string): Promise<boolean>;

	/** Hears that waiting plugin notices were dropped as past the most a server holds. */
	noticesDropped?(guildId: string): void;
}

/**
 * One server's detection settings and limits. Everything detection reads or writes is scoped to
 * this server.
 */
export interface DetectionGuildContext {
	/** The server. */
	readonly guildId: string;

	/** The server's detection settings. */
	readonly config: DetectionConfig;

	/** What was gathered about each submitted signal, in order, for conditions to read. */
	readonly facts?: readonly (SignalFacts | undefined)[];

	/**
	 * Gets one of the server's tier limits.
	 *
	 * @param key The limit.
	 * @returns Its value.
	 */
	limit(key: TierLimitKey): number;
}

/**
 * How one signal of an observation was handled.
 *
 * - `stored` and `stored_without_content`: it was stored, without its content when storage is
 *   nearly full.
 * - `duplicate`: a retry of a signal already stored. Nothing counts twice.
 * - `rejected`: it's invalid or of an unknown kind, so it isn't stored.
 * - `refused`: storage is full.
 * - `disabled`: the server has detection turned off.
 */
export type SignalResult =
	| {
			readonly status: "stored" | "stored_without_content" | "duplicate";
			readonly signalId: string;
	  }
	| { readonly status: "rejected"; readonly reason: string }
	| { readonly status: "refused" | "disabled" };

/**
 * What an observation did to one case.
 */
export interface CaseResult {
	/** The flow the case belongs to. */
	readonly flowId: string;

	/** The case. */
	readonly caseId: string;

	/** Whether the case is new. */
	readonly isNew: boolean;

	/** The case's status afterwards. */
	readonly status: DetectionCaseStatus;

	/** The case's score afterwards. */
	readonly score: number;

	/** The new highest band to alert, or null when there's nothing new to alert. */
	readonly alertsBand: number | null;

	/** The flow's oldest case, expired to make room for this one. */
	readonly expiredCaseId: string | null;

	/** Whether the queue was full, so the flow's overflow rule applied. */
	readonly isQueueFull: boolean;

	/** Whether a step escalated it now, so it's alerted afresh. */
	readonly escalates: boolean;
}

/**
 * What storing an observation did.
 */
export interface SubmissionResult {
	/** One result per signal, in the order they were sent. */
	readonly signals: readonly SignalResult[];

	/** How many coverage gaps were reported on their own and rejected as invalid. */
	readonly rejectedGaps: number;

	/** The cases that opened or changed. */
	readonly cases: readonly CaseResult[];

	/** The flows that refused to open a case because the queue was full. */
	readonly refusedFlows: readonly DetectionFlow[];

	/** The flows whose overflow rule applied, including those that refused. */
	readonly fullQueueFlows: readonly DetectionFlow[];

	/** The flows with a route to a flow that's off or past the plan's limit. */
	readonly unroutedFlows: readonly DetectionFlow[];

	/** Whether anything was refused or stored without content because storage is full. */
	readonly isStorageFull: boolean;

	/** The bytes the detection store uses afterwards. */
	readonly usedBytes: number;
}

/**
 * Why a request to Jev or OpenAI failed.
 */
export type ModelFailure =
	| {
			/** The service rejected the request because of a rate limit. */
			readonly kind: "rate_limited";

			/** How long it asked callers to wait, if it said. */
			readonly retryAfterMs: number | null;

			/** What went wrong, without anything from the reply. */
			readonly message: string;
	  }
	| {
			/**
			 * - `timeout`: it didn't answer in time.
			 * - `unavailable`: it couldn't be reached, or failed while handling the request.
			 * - `account`: it refused Repaint's account, because of the key or missing funds.
			 * - `rejected`: it refused this request.
			 * - `invalid`: it answered with something Repaint can't read.
			 */
			readonly kind: "timeout" | "unavailable" | "account" | "rejected" | "invalid";

			/** What went wrong, without anything from the reply. */
			readonly message: string;
	  };

/**
 * What OpenAI's moderation said about one input. Each text and each image is asked about on its
 * own, so a request that failed can never pass for one that found nothing.
 */
export type ModerationOutcome =
	| {
			/** Marks an answer. */
			readonly ok: true;

			/** Whether OpenAI itself flagged each category. */
			readonly categories: Readonly<Record<string, boolean>>;

			/** Each category's score, from 0 to 1. */
			readonly scores: Readonly<Record<string, number>>;

			/** Which kinds of input each category was judged on, such as `text` or `image`. */
			readonly appliedInputTypes: Readonly<Record<string, readonly string[]>>;
	  }
	| { readonly ok: false; readonly failure: ModelFailure };

/**
 * What Jev scored one custom signal.
 */
export interface EvidenceScore {
	/** The custom signal's ID. */
	readonly signalId: string;

	/** The evidence found, from 0 to 4. */
	readonly score: number;

	/** Jev's confidence in the score, from 0 to 1. */
	readonly confidence: number;
}

/**
 * The message a scan is about.
 */
export interface ScanTarget {
	/** The message. */
	readonly messageId: string;

	/** Its channel. */
	readonly channelId: string;

	/** Its author. */
	readonly authorId: string;

	/** The message's text, or null when it has none. */
	readonly text: string | null;

	/** When the message was seen. Now by default. */
	readonly observedAt?: Date;

	/**
	 * For an edit, the kinds its findings may be reported afresh for, and when it was edited, which
	 * keeps a repeat finding from counting twice.
	 */
	readonly renews?: { readonly kinds: readonly string[]; readonly at: number };

	/**
	 * For a member's profile, the surfaces read and the keyed hash of what was read. The target
	 * is then the member, not a message.
	 */
	readonly account?: { readonly surfaces: readonly AccountSurface[]; readonly key: string };
}

/**
 * A signal's allowance for its columns and indexes, before its details and content. Every stored
 * row counts a fixed allowance like this plus the size of its variable parts. Case signal links
 * are covered by the history entry written for each one.
 */
const SIGNAL_BASE_BYTES = 512;

/**
 * A case's allowance.
 */
export const CASE_BYTES = 512;

/**
 * A history entry's allowance, before its data.
 */
const EVENT_BASE_BYTES = 256;

/**
 * An action's allowance, before its settings.
 */
const ACTION_BASE_BYTES = 384;

/**
 * A coverage gap's allowance.
 */
export const GAP_BYTES = 256;

/**
 * The bytes one list of skipped messages takes before its IDs.
 */
export const SKIP_ROW_BYTES = 256;

/**
 * The bytes each listed skipped message takes.
 */
export const SKIP_ID_BYTES = 24;

/**
 * The bytes one day's count of unlisted skipped messages takes.
 */
export const SKIP_DAY_BYTES = 128;

/**
 * Measures a signal.
 *
 * @param signal Its details, related subjects, and content.
 * @returns Its size with content, and how much of that is content.
 */
export function signalBytes(signal: {
	readonly evidence: unknown;
	readonly related: unknown;
	readonly content: unknown;
	readonly facts?: unknown;
}): { readonly total: number; readonly content: number } {
	const content = signal.content === null ? 0 : jsonBytes(signal.content);

	return {
		total:
			SIGNAL_BASE_BYTES +
			jsonBytes(signal.evidence) +
			jsonBytes(signal.related) +
			(signal.facts ? jsonBytes(signal.facts) : 0) +
			content,
		content
	};
}

/**
 * Measures a history entry.
 *
 * @param data Its data.
 * @returns Its size.
 */
export function eventBytes(data: unknown): number {
	return EVENT_BASE_BYTES + jsonBytes(data);
}

/**
 * Measures an action.
 *
 * @param params Its settings.
 * @returns Its size.
 */
export function actionBytes(params: unknown): number {
	return ACTION_BASE_BYTES + jsonBytes(params);
}

/**
 * HTTP statuses returned for an invalid API key or an account without funds.
 */
const ACCOUNT_STATUSES: ReadonlySet<number> = new Set([401, 402, 403]);

/**
 * Checks whether a status means Jev or OpenAI refused Repaint's account.
 *
 * @param status The HTTP status.
 * @returns Whether it does.
 */
export function isAccountStatus(status: number): boolean {
	return ACCOUNT_STATUSES.has(status);
}

/**
 * Describes a failed response by its status alone, so nothing from its body is logged. A body can
 * quote the scanned content.
 *
 * @param status The HTTP status.
 * @returns The description.
 */
export function describeStatus(status: number | undefined): string {
	return `The service replied with HTTP ${status ?? "an unknown status"}.`;
}
