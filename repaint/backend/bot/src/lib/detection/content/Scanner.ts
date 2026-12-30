import {
	CustomSignal,
	FilterBypassSettings,
	GapInput,
	MAX_FILE_URL_LENGTH,
	MAX_SIGNAL_FILES,
	PickReason,
	ScanConditionAnswer,
	SignalInput,
	WithheldReason
} from "@repaint/config";
import { DetectionGapReason } from "@repaint/database";
import { image } from "@typesafe-ai/sdk";
import {
	BLOCKED_TERMS_INPUT,
	BYPASS_CHECK_ID,
	BypassGap,
	BypassResolution,
	MessageScope,
	NO_BYPASS
} from "@lib/detection/content/Filters.js";
import {
	JevClient,
	JevScoreResult,
	JevCheck,
	ResultCache,
	ScanAnswer,
	answerKey
} from "@lib/detection/content/Classifiers.js";
import {
	PreparedMedia,
	CollectedMedia,
	MediaReference,
	hasAnyMedia
} from "@lib/detection/content/Media.js";
import { ModerationClient } from "@lib/detection/content/Moderation.js";
import {
	ContextLimits,
	ContextMessage,
	EarlierFlagged,
	buildScanState
} from "@lib/detection/content/Tracking.js";
import { GateSensitivity, QueueEntry, shouldEscalate } from "@lib/detection/content/Scheduling.js";
import {
	screenMessage,
	screenText,
	strictestImageVerdict,
	gapReasonFor,
	messageGap,
	signalFromBackup,
	signalFromBypass,
	signalFromModeration,
	signalFromUnchecked,
	signalsFromScores
} from "@lib/detection/content/Signals.js";
import { ModerationOutcome, ScanTarget } from "@lib/detection/Types.js";

/**
 * The parts of a message its text comes from.
 */
export interface TextSource {
	/** The message's own text. */
	readonly content?: string | null;

	/** The messages it forwards. */
	readonly messageSnapshots?: readonly { readonly content?: string | null }[];
}

/**
 * Gets the text a message is scanned as: its own, and the text of anything it forwards. The same
 * string is screened, sent to Jev, and stored, so a screen always covers what's kept.
 *
 * @param message The message.
 * @returns The text, or null when it has none.
 */
export function scanText(message: TextSource): string | null {
	const text = [message, ...(message.messageSnapshots ?? [])]
		.map(source => source.content?.trim() ?? "")
		.filter(Boolean)
		.join("\n");

	return text || null;
}

/**
 * The input a gap names when a message wasn't scanned.
 */
export const MESSAGE_TEXT_INPUT = "message_text";

/**
 * The input a gap names when a member's names and tag weren't scanned.
 */
export const ACCOUNT_TEXT_INPUT = "account_text";

/**
 * The input a gap names when a member's profile pictures weren't scanned.
 */
export const ACCOUNT_IMAGES_INPUT = "account_images";

/**
 * The input a gap names when Jev couldn't check a message against the custom signals.
 */
export const CUSTOM_SIGNALS_INPUT = "custom_signals";

/**
 * The input a gap names when Jev couldn't check a message for Filter bypass.
 */
export const FILTER_BYPASS_INPUT = "filter_bypass";

/**
 * The input a gap names when OpenAI couldn't stand in for Jev.
 */
export const FALLBACK_INPUT = "openai_fallback";

/**
 * The input a gap names for media that wasn't checked, in part or at all.
 */
export const MEDIA_INPUT = "message_media";

/**
 * How long scans pause after a rate limit that doesn't say how long, in milliseconds.
 */
export const DEFAULT_RATE_LIMIT_PAUSE_MS = 30_000;

/**
 * A message waiting to be scanned.
 */
export interface ScanJob extends QueueEntry {
	/** The server. */
	readonly guildId: string;

	/** The message, with the one string that's screened, sent, and stored. It may be empty. */
	readonly target: ScanTarget & { readonly text: string };

	/** The message as Jev reads it. */
	readonly message: ContextMessage;

	/** The message it replies to, if any. */
	readonly referenceId: string | null;

	/** Its media, forwarded media included. Embeds Discord adds later join until it starts. */
	media: CollectedMedia;

	/** Whether its scan has started, after which nothing more joins it. */
	started?: boolean;

	/** Whether OpenAI checks its images should it wait too long for Jev. */
	readonly backsUpImages?: boolean;

	/** Whether it waited too long for Jev, so only OpenAI checks its images. */
	isLate?: boolean;

	/** Whether it scans media Discord added after the message's own scan had started. */
	readonly isFollowUp?: boolean;

	/**
	 * Whether the message's text may be kept or sent again. A message's scans share it, so text one
	 * scan withholds goes nowhere from the others.
	 */
	readonly screening: {
		/** Why its content is withheld, if it is. */
		withheld: WithheldReason | null;

		/** OpenAI's answer about its text, once asked, for others who'd ask the same. */
		moderated?: ModerationOutcome;
	};

	/** Where it was sent and by whom, which decides the AutoMod rules that apply. */
	readonly scope: MessageScope;

	/** What scan conditions can read about its author and channel, as it arrived. */
	readonly conditionValues?: Readonly<Record<string, unknown>>;

	/** Whether the day's budget was already spent on it, so a retry doesn't spend it again. */
	spent: boolean;

	/** The UTC day its scan was spent from, which is where it's given back. */
	spentOn?: string;

	/** Whether its channel is heated enough that it reaches Jev while the gate holds others back. */
	readonly isRouted?: boolean;

	/** What made sampling likelier to pick it, said on its signals. */
	readonly readFor?: readonly PickReason[];

	/** Whether it's sent again: an edit, or a message once passed over. */
	readonly isRescan?: boolean;

	/** Whether it's held to be scanned after all, should its channel turn heated. */
	readonly mayBeRescanned?: boolean;

	/** The custom signal a flow's level asked Jev about it, which is all it's asked. */
	readonly asked?: string;

	/** For a profile, the share of the server's scans and queue profiles may take, in percent. */
	readonly accountShare?: number;

	/** For a profile, the keyed hashes of the values read, kept as withheld should they be. */
	readonly accountValues?: readonly string[];

	/** For a profile's pictures, whether an identical picture's answer is reused. */
	readonly reusesAccountImages?: boolean;
}

/**
 * Whether a server's media may be scanned, which needs a usable alert channel. `paused` is a
 * channel that's set and can't be used.
 */
export type MediaPolicy = "ready" | "paused" | "unset";

/**
 * What scanning needs of a server, read when the scan runs.
 */
export interface ScanServer {
	/** The custom signals to ask about. */
	readonly signals: readonly CustomSignal[];

	/** The Filter bypass settings, or null when it's off. */
	readonly bypass: FilterBypassSettings | null;

	/** Whether media may be scanned. */
	readonly media: MediaPolicy;

	/** Whether media posted without text may reuse the answer an identical post got. */
	readonly reusesResults: boolean;

	/** Whether OpenAI checks images Jev can't, as the backup image check. */
	readonly backsUpImages: boolean;

	/** How readily text reaches Jev while the server sheds load. */
	readonly gateSensitivity: GateSensitivity;

	/** The tier's Jev scans per minute. */
	readonly scansPerMinute: number;

	/** The tier's Jev scans per day. */
	readonly scansPerDay: number;

	/** The tier's Jev input tokens per month. */
	readonly tokensPerMonth: number;

	/**
	 * Checks whether the server's settings now keep a waiting message from being read.
	 *
	 * @param job The message.
	 * @returns Whether it's left out.
	 */
	leavesOut?(job: ScanJob): boolean;

	/**
	 * Answers the server's scan conditions for a message.
	 *
	 * @param job The message.
	 * @returns What it may be checked for.
	 */
	asks?(job: ScanJob): ScanAsks;
}

/**
 * What a server's scan conditions say of one message.
 */
export interface ScanAsks {
	/** The custom signals to ask about. */
	readonly signals: readonly CustomSignal[];

	/** Whether Filter bypass is asked about. */
	readonly isBypassAsked: boolean;

	/** Whether its media is read. */
	readonly media: ScanConditionAnswer;

	/** The checks left out because a condition couldn't be answered. */
	readonly unread: readonly string[];
}

/**
 * What surrounds a message, as the scanner reads it.
 */
export interface MessageContext {
	/** The messages it replies to, nearest first. */
	readonly replyChain: readonly ContextMessage[];

	/** The channel's earlier messages, oldest first. */
	readonly recent: readonly ContextMessage[];

	/** Earlier flagged content, newest first. */
	readonly earlierFlagged: readonly EarlierFlagged[];

	/** Whether the target is a member's profile, not a message. */
	readonly isProfile?: boolean;

	/** The server's own limits on that content. */
	readonly limits?: ContextLimits;
}

/**
 * What a scan did.
 *
 * - `scanned`: it ran. Signals were submitted; gaps with no signal are left to be recorded in
 *   batches.
 * - `unasked`: there was nothing to ask Jev about. Its gaps are what couldn't be checked.
 * - `skipped`: the message wasn't scanned, and why.
 * - `retry`: it should run again once Jev takes requests again.
 */
export type ScanResult =
	| { readonly status: "scanned"; readonly gaps: readonly GapInput[] }
	| { readonly status: "unasked"; readonly gaps: readonly GapInput[] }
	| { readonly status: "skipped"; readonly reason: DetectionGapReason }
	| { readonly status: "retry"; readonly afterMs: number };

/**
 * What the scanner works with.
 */
export interface ScannerDependencies {
	/** Jev. */
	readonly jev: Pick<JevClient, "score">;

	/** OpenAI, or null without a key, in which case nothing flagged is kept. */
	readonly moderation: Pick<ModerationClient, "moderateText" | "moderateImage"> | null;

	/** Whether Jev may be sent images. */
	readonly images: {
		/** Whether Repaint is set to send them at all. */
		readonly wanted: boolean;

		/**
		 * Checks whether images may be sent now.
		 *
		 * @returns Whether they may.
		 */
		allowed(): boolean;

		/**
		 * Hears that Jev refused a request that held images.
		 *
		 * @param message Why, without anything from the reply.
		 */
		rejected(message: string): void;

		/**
		 * Hears that Jev answered a request that held images.
		 */
		answered(): void;
	};

	/**
	 * Checks whether a server may be told of one more image nothing could check, and counts it.
	 *
	 * @param guildId The server.
	 * @returns Whether it may.
	 */
	mayFlagUnchecked(guildId: string): boolean;

	/**
	 * Remembers a profile's pictures as withheld, so they're never sent again.
	 *
	 * @param job The profile's scan.
	 */
	refusePictures?(job: ScanJob): void;

	/**
	 * Gets the frames of a message's media from the media service.
	 *
	 * @param items The media.
	 * @returns The frames, or why there are none.
	 */
	prepareMedia(items: readonly MediaReference[]): Promise<PreparedMedia>;

	/** The Jev model and timeout. */
	readonly jevOptions: { readonly model?: string; readonly timeout: number };

	/**
	 * Works out what Filter bypass checks a message for.
	 *
	 * @param job The message.
	 * @param settings The server's Filter bypass settings.
	 * @returns The question to ask, and what couldn't be checked.
	 */
	bypass(job: ScanJob, settings: FilterBypassSettings): Promise<BypassResolution>;

	/**
	 * Gets what surrounds a message, without any withheld message.
	 *
	 * @param job The message.
	 * @returns Its context.
	 */
	context(job: ScanJob): Promise<MessageContext>;

	/**
	 * Takes one request from the limit on Repaint's whole Jev account.
	 *
	 * @returns Zero when one was taken, or how long to wait, in milliseconds.
	 */
	takeAccountSlot(): Promise<number>;

	/** The answers kept for identical media posts. */
	readonly answers: Pick<ResultCache, "get" | "set">;

	/**
	 * Takes one scan from a server's daily budget, if any is left.
	 *
	 * @param guildId The server.
	 * @param limit The tier's scans per day.
	 * @returns The UTC day it was taken from, or null when none was left.
	 */
	takeDailyScan(guildId: string, limit: number, accountLimit?: number): Promise<string | null>;

	/**
	 * Checks whether a server has any of its monthly Jev tokens left.
	 *
	 * @param guildId The server.
	 * @param limit The tier's tokens per month.
	 * @returns Whether any are left.
	 */
	hasMonthlyTokens(guildId: string, limit: number): Promise<boolean>;

	/**
	 * Counts the Jev input tokens a scan used against the server's month, and tells the server
	 * when it nears or reaches its budget. It never throws.
	 *
	 * @param guildId The server.
	 * @param tokens The tokens used.
	 * @param limit The tier's tokens per month.
	 * @returns A promise that resolves once they're counted.
	 */
	spendMonthlyTokens(guildId: string, tokens: number, limit: number): Promise<void>;

	/**
	 * Gives a scan back to the day it was taken from. It never throws.
	 *
	 * @param guildId The server.
	 * @param day The UTC day.
	 * @returns A promise that resolves once it's given back.
	 */
	returnDailyScan(guildId: string, day: string, isAccount?: boolean): Promise<void>;

	/**
	 * Submits what a scan found.
	 *
	 * @param guildId The server.
	 * @param observation The signals and gaps.
	 * @returns A promise that resolves once they're stored.
	 */
	submit(
		guildId: string,
		observation: { readonly signals: SignalInput[]; readonly gaps: GapInput[] }
	): Promise<unknown>;

	/**
	 * Keeps a message from ever being used as context.
	 *
	 * @param job The message.
	 */
	forget(job: ScanJob): void;

	/**
	 * Reports that Jev refused Repaint's account.
	 *
	 * @param message What went wrong, without anything from the reply.
	 */
	onAccountRefused(message: string): void;
}

/**
 * What one scan found before it's submitted.
 */
interface Findings {
	/** The signals to submit. */
	readonly signals: SignalInput[];

	/** The checks that couldn't run. */
	readonly gaps: GapInput[];
}

/**
 * What one scan asks Jev about.
 */
interface ScanChecks {
	/** The server's custom signals. */
	readonly signals: readonly CustomSignal[];

	/** What Filter bypass asks, and what it couldn't check. */
	readonly bypass: BypassResolution;

	/** Both, as Jev's questions. */
	readonly questions: readonly JevCheck[];
}

/**
 * What one scan does with a message's media.
 */
interface MediaState {
	/** Whether the media is read. */
	readonly reads: boolean;

	/** The frames read from it. */
	frames: readonly Buffer[];

	/** Why some of the media isn't checked, or null when all of it is. */
	missed: DetectionGapReason | null;

	/** Whether the media service couldn't answer, so nothing is known of the media. */
	isUnread?: boolean;
}

/**
 * Whether a scan reuses an earlier identical post's answer, or may keep its own.
 */
interface ReuseState {
	/** Whether the post may reuse or keep an answer at all. */
	readonly reusable: boolean;

	/** The answer it reuses, or null. */
	readonly reused: ScanAnswer | null;

	/**
	 * Names the answer for whether Jev is sent the frames.
	 *
	 * @param images Whether Jev is sent the frames.
	 * @returns The key.
	 */
	key(images: boolean): string;

	/** Whether this scan asked OpenAI about the frames. */
	framesScreened: boolean;
}

/**
 * What Jev said about a message.
 */
interface JevAnswer {
	/** Its answer, or null when it wasn't asked. */
	readonly result: JevScoreResult | null;

	/** Whether it saw the frames. */
	readonly sawFrames: boolean;
}

/**
 * Scans one message: asks Jev about the server's custom signals and Filter bypass, with the
 * frames of its media where the server allows it. OpenAI stands in for whatever Jev couldn't
 * check, whatever would be kept is screened, and what was found is submitted. A check that
 * couldn't run always becomes a coverage gap.
 *
 * @param job The message.
 * @param server What the server checks for, and its limits.
 * @param isGated Whether the server is shedding load, so OpenAI decides what reaches Jev.
 * @param dependencies What the scanner works with.
 * @returns What the scan did.
 */
export async function scanMessage(
	job: ScanJob,
	server: ScanServer,
	isGated: boolean,
	dependencies: ScannerDependencies
): Promise<ScanResult> {
	job.started = true;

	// Left out since it was queued: nothing about it is sent, and it was the server's choice.
	if (server.leavesOut?.(job)) return { status: "unasked", gaps: [] };

	const { target } = job;
	const asks: ScanAsks = server.asks?.(job) ?? {
		signals: server.signals,
		isBypassAsked: true,
		media: "yes",
		unread: []
	};
	const resolved =
		server.bypass && asks.isBypassAsked
			? await dependencies.bypass(job, server.bypass)
			: NO_BYPASS;
	// A condition Repaint couldn't answer leaves a gap, unlike one that said no.
	const bypass = {
		...resolved,
		gaps: [
			...resolved.gaps,
			...asks.unread.map(input => ({ input, reason: DetectionGapReason.Unavailable }))
		]
	};
	const checks: ScanChecks = {
		signals: asks.signals,
		bypass,
		questions: bypass.check ? [...asks.signals, bypass.check] : asks.signals
	};
	const media = planMedia(job, server, asks.media);
	const hasText = target.text !== "";
	const unchecked = (): GapInput[] => toGaps(target, uncheckedInputs(bypass, media, false));

	if (!checks.questions.length) return { status: "unasked", gaps: toGaps(target, bypass.gaps) };
	if (!hasText && !media.reads) return { status: "unasked", gaps: unchecked() };

	const moderate = moderateOnce(job, dependencies);

	if (job.isFollowUp && hasText) {
		const withheld = await screenFollowUp(job, moderate, dependencies);

		// Without its text, the new media can't be judged as part of its message.
		if (withheld)
			return {
				status: withheld.asked ? "scanned" : "unasked",
				gaps: toGaps(target, [
					...bypass.gaps,
					{ input: MEDIA_INPUT, reason: DetectionGapReason.Unsupported }
				])
			};
	}

	// OpenAI can't read text inside media, so its opinion of the text can't rule media out.
	const gated = isGated && !media.reads ? await gateText(job, server, moderate) : false;

	if (gated === null) return { status: "skipped", reason: DetectionGapReason.NotEscalated };

	const isHeldFromJev = gated || (hasText && (await screensRescan(job, moderate, dependencies)));

	const backsUp = server.backsUpImages && media.reads && !target.account;

	// Its turn with Jev is gone, and there's no image left for OpenAI to check.
	if (job.isLate && !backsUp)
		return { status: "skipped", reason: DetectionGapReason.OverBudget };

	const canSendImages = media.reads && dependencies.images.allowed();
	// Text OpenAI's screen withholds isn't sent to Jev at all, images or not, since Jev would
	// read it with them. OpenAI's answer stands in.
	const wantsJev = !job.isLate && !isHeldFromJev && (hasText || canSendImages);
	// A month's tokens are checked before its day's scans, so a spent month doesn't use them.
	const hasTokens =
		!wantsJev ||
		job.spent ||
		(await dependencies.hasMonthlyTokens(job.guildId, server.tokensPerMonth));

	// OpenAI costs no tokens, so it can still check images.
	if (!hasTokens && !backsUp)
		return { status: "skipped", reason: DetectionGapReason.OverBudget };

	const asksJev = wantsJev && hasTokens;

	// Images Jev can't be sent don't use the limit on Repaint's Jev account.
	if (asksJev) {
		const wait = await dependencies.takeAccountSlot();

		if (wait > 0) return { status: "retry", afterMs: wait };
	}

	// Every message that's read or sent costs one of the day's scans, whether Jev or only OpenAI
	// ends up checking it. Without that, images Jev can't see would have no limit. It's taken
	// before anything is downloaded, and given back when an earlier answer is reused.
	if (!job.spent) {
		const day = await dependencies.takeDailyScan(
			job.guildId,
			server.scansPerDay,
			// Profiles may use only their share of the day's scans.
			...(job.accountShare === undefined
				? []
				: [Math.floor((server.scansPerDay * job.accountShare) / 100)])
		);

		if (day === null) return { status: "skipped", reason: DetectionGapReason.OverBudget };

		job.spent = true;
		job.spentOn = day;
	}

	if (media.reads) await readFrames(job, media, dependencies);

	const reuse = planReuse(job, server, checks, media, canSendImages, dependencies);
	const answer = reuse.reused
		? reusedAnswer(reuse.reused, canSendImages)
		: asksJev
			? await askJev(job, checks, media, canSendImages, dependencies)
			: { result: null, sawFrames: false };
	const { result } = answer;

	// Only a request Jev really answered costs tokens; a reused answer costs none.
	if (!reuse.reused && result?.ok && result.inputTokens > 0)
		await dependencies.spendMonthlyTokens(
			job.guildId,
			result.inputTokens,
			server.tokensPerMonth
		);

	if (result && !result.ok && result.failure.kind === "rate_limited")
		return {
			status: "retry",
			afterMs: result.failure.retryAfterMs ?? DEFAULT_RATE_LIMIT_PAUSE_MS
		};

	const unseenFrames = answer.sawFrames ? [] : media.frames;

	if (unseenFrames.length) media.missed = DetectionGapReason.Unsupported;

	const screenFrames = screenFramesOnce(media.frames, reuse, dependencies);
	const found = await jevFindings(job, checks, result, moderate, dependencies);
	const fallback = await standIn(
		job,
		{ result, isHeldFromJev },
		unseenFrames,
		moderate,
		// The backup check has its own answer for the images.
		backsUp ? async () => [] : screenFrames,
		dependencies
	);
	const backup = backsUp
		? await backUpImages(job, media, unseenFrames, moderate, screenFrames, dependencies)
		: [];
	const isOverBudget = hasText && (job.isLate || !hasTokens);
	const findings: Findings = {
		signals: [...found.signals, ...fallback.signals, ...backup],
		gaps: [
			...found.gaps,
			...fallback.gaps,
			...(isHeldFromJev ? unaskedGaps(job, checks, DetectionGapReason.Unsupported) : []),
			...(isOverBudget && !isHeldFromJev
				? unaskedGaps(job, checks, DetectionGapReason.OverBudget)
				: [])
		]
	};

	if (!findings.signals.length) {
		await settleReuse(job, reuse, { answer, bypass, screenFrames }, dependencies);

		return {
			// The server's turn is given back only when nothing outside Repaint was called. A reused
			// answer's media was still read, which keeps reposts limited by the minute.
			status: result || media.reads || isHeldFromJev ? "scanned" : "unasked",
			gaps: [...findings.gaps, ...unchecked()]
		};
	}

	await submitFindings(job, findings, { bypass, media, moderate, screenFrames }, dependencies);
	await settleReuse(job, reuse, { answer, bypass, screenFrames }, dependencies);

	return { status: "scanned", gaps: [] };
}

/**
 * Decides whether a post may reuse an earlier identical post's answer, and finds one. Jev judges
 * text, media, and what surrounds them together, so only media posted without text qualifies,
 * and only when every file was read. Without OpenAI nothing flagged is kept, so nothing is reused.
 *
 * @param job The message.
 * @param server Whether the server reuses answers.
 * @param checks What Jev is asked.
 * @param media What the scan did with the media.
 * @param canSendImages Whether Jev may be sent images.
 * @param dependencies What the scanner works with.
 * @returns Whether it may reuse or keep an answer, and the one it reuses.
 */
function planReuse(
	job: ScanJob,
	server: ScanServer,
	checks: ScanChecks,
	media: MediaState,
	canSendImages: boolean,
	dependencies: ScannerDependencies
): ReuseState {
	const reusable =
		// Identical pictures of profiles have nothing around them to differ, and their own switch.
		(job.target.account ? job.reusesAccountImages === true : server.reusesResults) &&
		job.target.text === "" &&
		media.reads &&
		media.missed === null &&
		dependencies.moderation !== null;
	const key = (images: boolean): string =>
		answerKey({
			guildId: job.guildId,
			frames: media.frames,
			checks: checks.questions,
			model: dependencies.jevOptions.model,
			images
		});
	const reused = reusable ? dependencies.answers.get(key(canSendImages)) : null;

	return { reusable, reused, key, framesScreened: false };
}

/**
 * Turns a reused answer into what Jev would have said. What surrounds the new post isn't read:
 * the earlier answer stands for it.
 *
 * @param reused The reused answer.
 * @param images Whether Jev is sent images now, which the answer's key matched.
 * @returns Jev's answer, as the earlier post got it.
 */
function reusedAnswer(reused: ScanAnswer, images: boolean): JevAnswer {
	if (!reused.scores) return { result: null, sawFrames: false };

	return {
		result: {
			ok: true,
			scores: reused.scores,
			unanswered: [],
			requestId: null,
			// Reusing an answer asks Jev nothing.
			inputTokens: 0
		},
		sawFrames: images
	};
}

/**
 * Keeps a scan's answer for an identical post when it's whole, and gives back the day's scan when
 * an earlier answer was reused without asking any model.
 *
 * @param job The message.
 * @param reuse Whether the scan reused an answer.
 * @param state Jev's answer, what Filter bypass couldn't check, and OpenAI's frame answers.
 * @param dependencies What the scanner works with.
 * @returns A promise that resolves once it's settled.
 */
async function settleReuse(
	job: ScanJob,
	reuse: ReuseState,
	state: {
		readonly answer: JevAnswer;
		readonly bypass: BypassResolution;
		readonly screenFrames: () => Promise<(ModerationOutcome | undefined)[]>;
	},
	dependencies: ScannerDependencies
): Promise<void> {
	if (reuse.reused) {
		if (reuse.framesScreened || job.spentOn === undefined) return;

		await dependencies.returnDailyScan(
			job.guildId,
			job.spentOn,
			job.accountShare !== undefined
		);
		job.spent = false;
		job.spentOn = undefined;

		return;
	}

	if (!reuse.reusable || state.bypass.gaps.length || state.bypass.omitted) return;

	const { result, sawFrames } = state.answer;
	// Jev answered every question about the frames, or is never sent any. What OpenAI said
	// because Jev refused images isn't an answer to reuse.
	const isAnswered = sawFrames
		? result?.ok === true && result.unanswered.length === 0
		: !dependencies.images.wanted && result === null;

	if (!isAnswered) return;

	const screens = reuse.framesScreened ? await state.screenFrames() : null;
	const answered = screens?.filter(screen => screen?.ok === true) ?? null;

	if (screens && answered?.length !== screens.length) return;

	dependencies.answers.set(reuse.key(sawFrames), {
		scores: result?.ok ? result.scores : null,
		screens: answered
	});
}

/**
 * Decides whether a message's media is read. It's read only where the server allows it, and media
 * that isn't read is recorded as not checked, with why. Media the server's condition leaves out
 * is its choice, and isn't recorded.
 *
 * @param job The message.
 * @param server Whether the server allows media to be read.
 * @param asked What the server's media condition says of the message.
 * @returns What the scan does with the media.
 */
function planMedia(job: ScanJob, server: ScanServer, asked: ScanConditionAnswer): MediaState {
	const reads = asked === "yes" && server.media === "ready" && job.media.media.length > 0;
	let missed: DetectionGapReason | null = null;

	// With no alert channel no media is read at all, which each case notes once instead.
	if (hasAnyMedia(job.media) && !reads && asked !== "no" && server.media !== "unset")
		missed =
			asked === "unknown" || server.media === "paused"
				? DetectionGapReason.Unavailable
				: DetectionGapReason.Unsupported;

	return { reads, frames: [], missed };
}

/**
 * Reads a message's media into frames. Media read only in part, or not at all, is recorded as not
 * fully checked.
 *
 * @param job The message.
 * @param media What the scan does with the media.
 * @param dependencies What the scanner works with.
 * @returns A promise that resolves once the frames are read.
 */
async function readFrames(
	job: ScanJob,
	media: MediaState,
	dependencies: ScannerDependencies
): Promise<void> {
	const prepared = await dependencies.prepareMedia(job.media.media);

	if (!prepared.ok) {
		media.missed = prepared.reason;
		media.isUnread = true;
		return;
	}

	media.frames = prepared.frames;

	if (prepared.unchecked + job.media.unchecked > 0 || !prepared.frames.length)
		media.missed = DetectionGapReason.Failed;
}

/**
 * Screens a follow-up's text before it's sent again. The message's first scan may still be waiting
 * on OpenAI, so OpenAI is asked first, and text any scan withheld goes nowhere.
 *
 * @param job The follow-up.
 * @param moderate Gives OpenAI's answer about the text.
 * @param dependencies What the scanner works with.
 * @returns Whether OpenAI was asked, when the text is withheld, or null when it may be sent.
 */
async function screenFollowUp(
	job: ScanJob,
	moderate: () => Promise<ModerationOutcome | undefined>,
	dependencies: ScannerDependencies
): Promise<{ readonly asked: boolean } | null> {
	const asked = !job.screening.withheld && dependencies.moderation !== null;

	if (asked && screenText(await moderate()) === "unchecked") {
		job.screening.withheld = "unchecked";
		dependencies.forget(job);
	}

	return job.screening.withheld ? { asked } : null;
}

/**
 * Asks OpenAI about a message's text at most once, however often the answer is needed. Text
 * flagged as sexual content involving minors is never used as context or sent again.
 *
 * @param job The message.
 * @param dependencies What the scanner works with.
 * @returns A function that gives OpenAI's answer, or undefined without text or OpenAI.
 */
function moderateOnce(
	job: ScanJob,
	dependencies: ScannerDependencies
): () => Promise<ModerationOutcome | undefined> {
	let moderated: Promise<ModerationOutcome> | null = null;

	return async () => {
		if (!job.target.text || !dependencies.moderation) return undefined;

		moderated ??= dependencies.moderation.moderateText(job.target.text);

		const outcome = await moderated;

		// Kept for whoever else would have asked, such as sampling of the channel's mood.
		job.screening.moderated = outcome;

		if (screenText(outcome) === "flagged") {
			job.screening.withheld = "sexual_minors";
			dependencies.forget(job);
		}

		return outcome;
	};
}

/**
 * Asks OpenAI about every frame at most once, however often the answers are needed. A reused
 * answer's frame answers stand in for asking.
 *
 * @param frames The frames.
 * @param reuse Whether the scan reuses an answer, which notes when OpenAI is asked.
 * @param dependencies What the scanner works with.
 * @returns A function that gives an answer per frame, each undefined without OpenAI.
 */
function screenFramesOnce(
	frames: readonly Buffer[],
	reuse: ReuseState,
	dependencies: ScannerDependencies
): () => Promise<(ModerationOutcome | undefined)[]> {
	const earlier = reuse.reused?.screens;
	let screens: Promise<(ModerationOutcome | undefined)[]> | null = earlier
		? Promise.resolve([...earlier])
		: null;

	return () => {
		if (!screens) {
			reuse.framesScreened = frames.length > 0 && dependencies.moderation !== null;
			screens = Promise.all(
				frames.map(async frame => dependencies.moderation?.moderateImage(frame))
			);
		}

		return screens;
	};
}

/**
 * Asks Jev about a message, with its frames when Jev may be sent images. When Jev refuses the
 * images, which its experimental image input can, the text is still checked.
 *
 * @param job The message.
 * @param checks What to ask about.
 * @param media What the scan does with the media.
 * @param canSendImages Whether Jev may be sent images.
 * @param dependencies What the scanner works with.
 * @returns Jev's answer, and whether it saw the frames.
 */
async function askJev(
	job: ScanJob,
	checks: ScanChecks,
	media: MediaState,
	canSendImages: boolean,
	dependencies: ScannerDependencies
): Promise<JevAnswer> {
	const hasText = job.target.text !== "";
	let sendsImages = canSendImages && media.frames.length > 0;

	if (!hasText && !sendsImages) return { result: null, sawFrames: false };

	const context = await dependencies.context(job);
	const ask = (withImages: boolean): Promise<JevScoreResult> =>
		dependencies.jev.score(
			buildScanState(job.message, {
				...context,
				media: withImages ? media.frames.map(frame => image(frame)) : []
			}),
			checks.questions,
			{ ...dependencies.jevOptions, images: withImages }
		);
	let result: JevScoreResult | null = await ask(sendsImages);

	if (sendsImages && !result.ok && result.failure.kind === "rejected") {
		dependencies.images.rejected(result.failure.message);
		sendsImages = false;
		result = hasText ? await ask(false) : null;
	} else if (sendsImages && result.ok) dependencies.images.answered();

	return { result, sawFrames: sendsImages && result?.ok === true };
}

/**
 * Turns Jev's answer into signals and gaps. Flagged text is screened, since only flagged text is
 * kept.
 *
 * @param job The message.
 * @param checks What Jev was asked about.
 * @param result Jev's answer, or null when it wasn't asked.
 * @param moderate Gives OpenAI's answer about the text.
 * @param dependencies What the scanner works with.
 * @returns What Jev found, and what it couldn't check.
 */
async function jevFindings(
	job: ScanJob,
	checks: ScanChecks,
	result: JevScoreResult | null,
	moderate: () => Promise<ModerationOutcome | undefined>,
	dependencies: ScannerDependencies
): Promise<Findings> {
	const { target } = job;
	const { check } = checks.bypass;

	if (!result) return { signals: [], gaps: [] };

	if (!result.ok) {
		if (result.failure.kind === "account")
			dependencies.onAccountRefused(result.failure.message);

		const reason = gapReasonFor(result.failure);
		const gaps: GapInput[] = [];

		if (checks.signals.length) gaps.push(messageGap(target, CUSTOM_SIGNALS_INPUT, reason));
		if (check) gaps.push(messageGap(target, FILTER_BYPASS_INPUT, reason));

		return { signals: [], gaps };
	}

	const gaps = result.unanswered.map(id =>
		messageGap(
			target,
			id === BYPASS_CHECK_ID ? FILTER_BYPASS_INPUT : `custom_signal:${id}`,
			DetectionGapReason.Failed
		)
	);
	const found = (withheld: WithheldReason | null): SignalInput[] => {
		const data = { target, scores: result.scores, withheld };
		const bypassed = check ? signalFromBypass({ ...data, cutoff: check.cutoff }) : null;

		return [
			...signalsFromScores({ ...data, signals: checks.signals }),
			...(bypassed ? [bypassed] : [])
		];
	};
	const signals = found(null);

	if (!signals.length || !target.text) return { signals, gaps };

	const withheld = withheldReason(await moderate());

	if (withheld) job.screening.withheld = withheld;

	return { signals: withheld ? found(withheld) : signals, gaps };
}

/**
 * Asks OpenAI first while a server is behind. Text it doesn't think worth Jev's time is skipped,
 * unless its channel is heated, and text its screen withholds is never sent to Jev.
 *
 * @param job The message.
 * @param server The server's settings.
 * @param moderate Gives OpenAI's answer about the text.
 * @returns Whether the text is withheld from Jev, or null to skip the message.
 */
async function gateText(
	job: ScanJob,
	server: ScanServer,
	moderate: () => Promise<ModerationOutcome | undefined>
): Promise<boolean | null> {
	const outcome = await moderate();

	if (outcome && !shouldEscalate(outcome, server.gateSensitivity) && !job.isRouted) return null;

	return outcome !== undefined && screenText(outcome) === "flagged";
}

/**
 * Screens a message sent again before Jev reads it: its text may not be what was screened before,
 * or may have been withheld without a trace. Text the screen doesn't clear isn't sent to Jev.
 *
 * @param job The message.
 * @param moderate Gives OpenAI's answer about the text.
 * @param dependencies What the scanner works with.
 * @returns Whether its text is withheld from Jev.
 */
async function screensRescan(
	job: ScanJob,
	moderate: () => Promise<ModerationOutcome | undefined>,
	dependencies: ScannerDependencies
): Promise<boolean> {
	if (!job.isRescan || !dependencies.moderation) return false;

	const verdict = screenText(await moderate());

	if (verdict === "unchecked") {
		job.screening.withheld = "unchecked";
		dependencies.forget(job);
	}

	return verdict !== "cleared";
}

/**
 * Says what Jev wasn't asked about a message whose text wasn't sent to it.
 *
 * @param job The message.
 * @param checks What Jev would have been asked.
 * @param reason Why it wasn't asked.
 * @returns The gaps.
 */
function unaskedGaps(job: ScanJob, checks: ScanChecks, reason: DetectionGapReason): GapInput[] {
	return [
		...(checks.signals.length ? [messageGap(job.target, CUSTOM_SIGNALS_INPUT, reason)] : []),
		...(checks.bypass.check ? [messageGap(job.target, FILTER_BYPASS_INPUT, reason)] : [])
	];
}

/**
 * Has OpenAI stand in for whatever Jev didn't check: the text, when Jev couldn't answer, and the
 * frames, when Jev didn't see them.
 *
 * @param job The message.
 * @param jev Jev's answer, or null when it wasn't asked, and whether the gate withheld the text
 * from it.
 * @param unseenFrames The frames Jev didn't see.
 * @param moderate Gives OpenAI's answer about the text.
 * @param screenFrames Gives OpenAI's answer about each frame.
 * @param dependencies What the scanner works with.
 * @returns What OpenAI found, and what it couldn't check.
 */
async function standIn(
	job: ScanJob,
	{
		result,
		isHeldFromJev
	}: { readonly result: JevScoreResult | null; readonly isHeldFromJev: boolean },
	unseenFrames: readonly Buffer[],
	moderate: () => Promise<ModerationOutcome | undefined>,
	screenFrames: () => Promise<(ModerationOutcome | undefined)[]>,
	dependencies: ScannerDependencies
): Promise<Findings> {
	const { target } = job;
	const needsText = (isHeldFromJev || (result !== null && !result.ok)) && target.text !== "";

	if (!needsText && !unseenFrames.length) return { signals: [], gaps: [] };

	const textOutcome = needsText ? await moderate() : undefined;
	// When Jev didn't see the frames, it saw none of them.
	const frameOutcomes = unseenFrames.length
		? (await screenFrames()).filter(outcome => outcome !== undefined)
		: [];
	const failure = [...(textOutcome ? [textOutcome] : []), ...frameOutcomes].find(
		outcome => !outcome.ok
	);
	const gaps: GapInput[] = [];

	if (!dependencies.moderation || (needsText && !textOutcome) || failure)
		gaps.push(
			messageGap(
				target,
				FALLBACK_INPUT,
				failure && !failure.ok
					? gapReasonFor(failure.failure)
					: DetectionGapReason.Unavailable
			)
		);

	const signal = signalFromModeration({
		target,
		outcome: textOutcome,
		countsText: needsText,
		frames: frameOutcomes,
		withheld: null
	});

	return { signals: signal ? [signal] : [], gaps };
}

/**
 * Has OpenAI check the images Jev didn't see. Where OpenAI couldn't either, or the media service
 * couldn't read them, that itself is flagged, up to a number an hour.
 *
 * @param job The message.
 * @param media What the scan did with the media.
 * @param unseenFrames The frames Jev wasn't shown.
 * @param moderate Gives OpenAI's answer about the text.
 * @param screenFrames Gives OpenAI's answer about each frame.
 * @param dependencies What the scanner works with.
 * @returns The signal to submit, if any.
 */
async function backUpImages(
	job: ScanJob,
	media: MediaState,
	unseenFrames: readonly Buffer[],
	moderate: () => Promise<ModerationOutcome | undefined>,
	screenFrames: () => Promise<(ModerationOutcome | undefined)[]>,
	dependencies: ScannerDependencies
): Promise<SignalInput[]> {
	const { target } = job;
	const outcomes = unseenFrames.length ? await screenFrames() : [];
	const frames = outcomes.filter(outcome => outcome !== undefined);
	const found = signalFromBackup({ target, frames, withheld: null });
	const isUnchecked = media.isUnread === true || outcomes.some(outcome => outcome?.ok !== true);

	if (!found && !(isUnchecked && dependencies.mayFlagUnchecked(job.guildId))) return [];

	// The text is kept with the signal, so it's screened first.
	const withheld = target.text ? withheldReason(await moderate()) : null;

	if (withheld) job.screening.withheld = withheld;

	const signal = found
		? signalFromBackup({ target, frames, withheld })
		: signalFromUnchecked(target, withheld);

	return signal ? [signal] : [];
}

/**
 * Submits a scan's signals. A message whose content is withheld is never used as context again.
 * A flagged message's images are screened while its frames are still here, since nothing downloads
 * flagged media again to ask. Discord's links to its files are kept for its alert, since a flow may
 * delete the message before anyone looks, but never when its text is withheld or its images were
 * flagged as involving minors. What a flagged message wasn't checked for goes on its signals, so
 * its case shows it.
 *
 * @param job The message.
 * @param findings What the scan found.
 * @param state What Filter bypass couldn't check, the media, and OpenAI's answers.
 * @param dependencies What the scanner works with.
 * @returns A promise that resolves once they're submitted.
 */
async function submitFindings(
	job: ScanJob,
	findings: Findings,
	state: {
		readonly bypass: BypassResolution;
		readonly media: MediaState;
		readonly moderate: () => Promise<ModerationOutcome | undefined>;
		readonly screenFrames: () => Promise<(ModerationOutcome | undefined)[]>;
	},
	dependencies: ScannerDependencies
): Promise<void> {
	const { media } = state;
	let signals = findings.signals;

	if (signals.some(signal => signal.content === undefined)) dependencies.forget(job);

	if (hasAnyMedia(job.media)) {
		const screened = screenMessage({
			hasText: job.target.text !== "",
			text: await state.moderate(),
			images: await state.screenFrames()
		});
		const images = strictestImageVerdict(
			// Withheld text withholds the images too, even those never read.
			screened.textWithheld ? [screened.textWithheld] : screened.images,
			!media.reads || media.missed === DetectionGapReason.Failed || !media.frames.length
		);

		// A profile picture flagged as sexual is never sent again.
		if (job.target.account && (images === "sexual" || images === "sexual_minors"))
			dependencies.refusePictures?.(job);
		// An emoji is linked only when the images weren't cleared, since it may be why.
		const linkable =
			screened.textWithheld || images === "sexual_minors" || job.target.account
				? []
				: job.media.media.filter(
						({ source }) => source !== "emoji" || images !== "cleared"
					);
		// One link too many or too long would have the whole signal refused.
		const files = linkable
			.map(({ url }) => url)
			.filter(url => url.length <= MAX_FILE_URL_LENGTH)
			.slice(0, MAX_SIGNAL_FILES);
		const isLinked =
			files.length > 0 && files.length === linkable.length && !job.media.unchecked;

		signals = signals.map(signal => ({
			...signal,
			evidence: {
				...(typeof signal.evidence === "object" && signal.evidence !== null
					? signal.evidence
					: {}),
				images,
				...(isLinked ? { linked: true } : {})
			},
			...(files.length
				? { content: { text: "", ...(signal.content as object | undefined), files } }
				: {})
		}));
	}

	const { readFor, asked } = job;
	const { account } = job.target;

	if (account)
		signals = signals.map(signal => ({
			...signal,
			evidence: {
				...(typeof signal.evidence === "object" && signal.evidence !== null
					? signal.evidence
					: {}),
				account_surfaces: [...account.surfaces]
			}
		}));

	// An answer to a flow's question asks nothing more.
	if (asked)
		signals = signals.map(signal => ({
			...signal,
			evidence: {
				...(typeof signal.evidence === "object" && signal.evidence !== null
					? signal.evidence
					: {}),
				asked: true
			}
		}));

	if (readFor?.length)
		signals = signals.map(signal => ({
			...signal,
			evidence: {
				...(typeof signal.evidence === "object" && signal.evidence !== null
					? signal.evidence
					: {}),
				read_for: [...readFor]
			}
		}));

	const unchecked = uncheckedInputs(state.bypass, media, true);

	if (unchecked.length)
		signals = signals.map(signal => ({
			...signal,
			gaps: [...(signal.gaps ?? []), ...unchecked]
		}));

	// A follow-up's signals can repeat ones its message already has, which are dropped with their
	// gaps, so its media gap is also sent on its own.
	await dependencies.submit(job.guildId, {
		signals,
		gaps:
			job.isFollowUp && media.missed
				? [...findings.gaps, messageGap(job.target, MEDIA_INPUT, media.missed)]
				: findings.gaps
	});
}

/**
 * Lists what a scan couldn't check: what Filter bypass couldn't read, the blocked terms that
 * didn't fit, and media that wasn't fully checked.
 *
 * @param bypass What Filter bypass couldn't check.
 * @param media What the scan did with the media.
 * @param withOmitted Whether to include the blocked terms that didn't fit, which only flagged
 * messages note.
 * @returns What wasn't checked, and why.
 */
function uncheckedInputs(
	bypass: BypassResolution,
	media: MediaState,
	withOmitted: boolean
): BypassGap[] {
	const unchecked = [...bypass.gaps];

	if (withOmitted && bypass.omitted)
		unchecked.push({ input: BLOCKED_TERMS_INPUT, reason: DetectionGapReason.OverBudget });
	if (media.missed) unchecked.push({ input: MEDIA_INPUT, reason: media.missed });

	return unchecked;
}

/**
 * Turns what wasn't checked into a message's gaps.
 *
 * @param target The message.
 * @param unchecked What wasn't checked, and why.
 * @returns The gaps.
 */
function toGaps(target: ScanTarget, unchecked: readonly BypassGap[]): GapInput[] {
	return unchecked.map(gap => messageGap(target, gap.input, gap.reason));
}

/**
 * Gets why a message's text may not be kept.
 *
 * @param outcome What OpenAI said about it, if it was asked.
 * @returns The reason, or null when it may be kept.
 */
function withheldReason(outcome: ModerationOutcome | undefined): WithheldReason | null {
	return screenMessage({ hasText: true, text: outcome, images: [] }).textWithheld;
}
