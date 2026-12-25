import { createHash } from "node:crypto";
import { MessageReferenceType, Snowflake } from "@discordjs/core";
import {
	ChannelPulse,
	ChannelShare,
	ChannelSigns,
	FilterBypassSettings,
	GapInput,
	NO_SIGNS,
	PickReason,
	QUICK_EDIT_MS,
	Sampler,
	SignalInput,
	AskJevStepSchema,
	accountSignals,
	activeCustomSignals,
	activeSurfaces,
	askableSignal,
	customSignalKindName,
	answerScanCondition,
	hasRunningContentFlow,
	hasScanConditions,
	hearsRiskCheck,
	memberValues,
	rateMessage,
	readDictionaries,
	retentionCutoffs,
	scanConditionReads,
	scanConditions
} from "@repaint/config";
import { DashboardPipeline } from "@repaint/dashboard-contracts";
import {
	DetectionAction,
	DetectionCase,
	DetectionCaseStatus,
	DetectionGapReason,
	DetectionSubjectType,
	SignalSource
} from "@repaint/database";
import { GuildMessage } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { env } from "@root/Env.js";
import { client, database, gatewayRedis, log } from "@root/Runtime.js";
import { SkippedMessage, unlistedSkips } from "@lib/detection/Skips.js";
import { ActionOutcome } from "@lib/detection/ActionQueue.js";
import { AccountPictures, AccountReading, AccountText } from "@lib/detection/AccountScans.js";
import ScanStore, { AskableMessage, utcDay, utcMonth } from "@lib/detection/ScanStore.js";
import {
	AutomodRuleCache,
	BypassResolution,
	MessageScope,
	resolveBypass,
	ScopeSettings,
	authorVerdict,
	channelVerdict,
	scopeVerdict
} from "@lib/detection/content/Filters.js";
import {
	ChannelHistory,
	LateEmbeds,
	WatchedMessage,
	embedMedia,
	watchedMessage,
	ContextMessage,
	EDIT_WINDOW_MS,
	EditThrottle,
	HOT_WINDOW_MS,
	PassedOver,
	RescanLimits
} from "@lib/detection/content/Tracking.js";
import { JevClient, ResultCache } from "@lib/detection/content/Classifiers.js";
import {
	PreparedMedia,
	readMedia,
	mediaService,
	closeMediaService,
	CollectedMedia,
	MediaReference,
	collectMedia,
	hasAnyMedia,
	withForwardedMedia
} from "@lib/detection/content/Media.js";
import { ModerationClient } from "@lib/detection/content/Moderation.js";
import { ModerationOutcome } from "@lib/detection/Types.js";
import {
	scanText,
	ACCOUNT_IMAGES_INPUT,
	FILTER_BYPASS_INPUT,
	MESSAGE_TEXT_INPUT,
	MediaPolicy,
	MessageContext,
	ScanAsks,
	ScanJob,
	ScanServer,
	scanMessage
} from "@lib/detection/content/Scanner.js";
import { categoryOf, countActiveInfractions } from "@lib/detection/Facts.js";
import { ScanScheduler, ImageBreaker } from "@lib/detection/content/Scheduling.js";
import { messageGap } from "@lib/detection/content/Signals.js";
import {
	canReviewCases,
	cachedChannel,
	findMember,
	AlertChannelManager,
	DETECTION_ALERT_WEBHOOKS
} from "@lib/detection/managers/Discord.js";
import { budgetNotice, budgetResetsAt } from "@lib/detection/TokenBudget.js";
import { PeakManager, RiskManager } from "@lib/detection/managers/RiskManager.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Live } from "@lib/live/Live.js";
import { Priorities, NO_VERDICTS, Sentiment } from "@lib/detection/Risk.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { DetectionManager } from "@lib/detection/managers/DetectionManager.js";
import { MessageManager } from "@lib/Messages.js";

/**
 * How urgent a profile is: no more than an ordinary message.
 */
const ACCOUNT_RISK = 0.2;

/**
 * How long a profile change is claimed for one worker, in milliseconds.
 */
const ACCOUNT_CLAIM_MS = 10 * 60_000;

/**
 * The most of a member's recent messages looked at for a case's question.
 */
const ASKED_CANDIDATES = 40;

/**
 * How urgent a flow's question is: it goes ahead of passing talk.
 */
const ASKED_RISK = 0.9;

/**
 * The most withheld messages remembered.
 */
const MAX_HELD = 10_000;

/**
 * Why a message may be passed over and scanned after all, should its channel turn heated.
 */
const PASSABLE_REASONS: ReadonlySet<DetectionGapReason> = new Set([
	DetectionGapReason.SampledOut,
	DetectionGapReason.NotEscalated,
	DetectionGapReason.OverBudget
]);

/**
 * Remembers a message in a bounded set, forgetting the oldest past the bound.
 *
 * @param messages The set.
 * @param messageId The message.
 */
function remember(messages: Set<string>, messageId: string): void {
	messages.add(messageId);

	const oldest = messages.values().next();

	if (messages.size > MAX_HELD && !oldest.done) messages.delete(oldest.value);
}

/**
 * An edit, and the text before it where known.
 */
interface Edit {
	/** The edited message. */
	readonly message: GuildMessage;

	/** Its text before, or null where unknown. */
	readonly before: string | null;
}

/**
 * A member whose profile is read: who they are, and their roles, which can leave them out.
 */
export interface ProfiledMember {
	/** The member. */
	readonly id: string;

	/** Their roles. */
	readonly roles: Iterable<string>;
}

/**
 * How a message was rated for scanning.
 */
interface Rating {
	/** How risky it is, from 0 to 1. */
	readonly risk: number;

	/** Whether it reaches Jev while the gate holds others back. */
	readonly isRouted: boolean;

	/** What raised its risk. */
	readonly reasons: readonly PickReason[];

	/** Whether its author is a priority member. */
	readonly isPriority: boolean;

	/** The share of its channel's reviewed cases that were dismissed. */
	readonly falseShare: number;
}

/**
 * How long a member's count of infractions is held for scan conditions, in milliseconds.
 */
const COUNT_HELD_MS = 30_000;

/**
 * The most members' counts held at once.
 */
const MAX_HELD_COUNTS = 10_000;

/**
 * How long a message stays claimed, so no other worker scans it too, in milliseconds.
 */
const CLAIM_MS = 86_400_000;

/**
 * How often the scheduler is given a chance to act, in milliseconds.
 */
const TICK_MS = 1_000;

/**
 * How often a failure that would repeat for every message is reported, in milliseconds.
 */
const REPORT_EVERY_MS = 10 * 60_000;

/**
 * The most images nothing could check that a server is told of in an hour, so an outage doesn't
 * fill its queue.
 */
const UNCHECKED_PER_HOUR = 10;

/**
 * What exists only while AI Auto Moderation can scan.
 */
interface Scanning {
	/** The scan queues. */
	readonly scheduler: ScanScheduler;

	/** The timer that gives the scheduler its turns. */
	readonly timer: ReturnType<typeof setInterval>;
}

/**
 * Takes new messages from servers that scan, and gives the scanner and scheduler the bot's
 * clients, Redis, database, and settings. Nothing leaves Repaint unless a server has both AI Auto
 * Moderation and content scanning on, and Jev's key is set.
 */
export class ContentAnalysisManager {
	/**
	 * Jev, or null without a key, in which case nothing is scanned.
	 */
	private static readonly _jev = JevClient.create({
		apiKey: env.JEV_API_KEY,
		baseURL: env.JEV_BASE_URL
	});

	/**
	 * OpenAI, or null without a key, in which case no flagged content is kept.
	 */
	private static readonly _moderation = ModerationClient.create({
		apiKey: env.OPENAI_API_KEY
	});

	/**
	 * The recent messages of servers that scan.
	 */
	private static readonly _history = new ChannelHistory();

	/**
	 * What each channel has just been saying, for rating messages.
	 */
	private static readonly _pulse = new ChannelPulse();

	/**
	 * Each server's priority members, created when first used.
	 */
	private static _priorities: Priorities | null = null;

	/**
	 * Shares busy servers' scans among their channels.
	 */
	private static readonly _sampler = new Sampler();

	/**
	 * Each message's edits, scanned at most once a minute.
	 */
	private static readonly _edits = new EditThrottle<Edit>();

	/**
	 * What each channel lately passed over.
	 */
	private static readonly _passed = new PassedOver();

	/**
	 * Messages whose content was withheld lately, never sent again.
	 */
	private static readonly _held = new Set<string>();

	/**
	 * The limits on scanning again, created when first used.
	 */
	private static _rescanLimits: RescanLimits | null = null;

	/**
	 * Messages deleted lately, never sampled.
	 */
	private static readonly _gone = new Set<string>();

	/**
	 * Samples channels' moods, created when first used.
	 */
	private static _mood: Sentiment | null = null;

	/**
	 * Recent queued messages, whose embeds Discord may still add.
	 */
	private static readonly _embeds = new LateEmbeds();

	/**
	 * The daily budgets and earlier flagged content.
	 */
	private static readonly _scans = new ScanStore(database);

	/**
	 * Each server's AutoMod keyword rules, for Filter bypass.
	 */
	private static readonly _rules = new AutomodRuleCache(
		async guildId => (await client.fetchAutoModerationRules(guildId)).values(),
		(guildId, error, reason) => {
			if (reason === DetectionGapReason.MissingPermission)
				BotErrorManager.record({
					code: "detection_automod_rules",
					guildId,
					operation: "Check messages for Filter bypass."
				});
			else captureError(error, "Could not read AutoMod rules.", { guild_id: guildId });
		}
	);

	/**
	 * How many images nothing could check each server was told of this hour. In this process's
	 * memory, so a restart starts the hour over.
	 */
	private static readonly _unchecked = new Map<string, { until: number; count: number }>();

	/**
	 * Turns images off for a while after Jev keeps refusing them.
	 */
	private static readonly _imageBreaker = new ImageBreaker();

	/**
	 * When each repeating failure was last reported.
	 */
	private static readonly _reportedAt = new Map<string, number>();

	/**
	 * The scheduler, once the first message needs it.
	 */
	private static _scanning: Scanning | null = null;

	/**
	 * Whether the bot is shutting down.
	 */
	private static _isStopped = false;

	/**
	 * Members' infraction counts as last read for scan conditions.
	 */
	private static readonly _infractionCounts = new Map<
		string,
		{ readonly until: number; readonly count: Promise<number | null> }
	>();

	/**
	 * Takes a new message: keeps it as context, and queues it to be scanned when its server scans
	 * and there's something to check it for.
	 *
	 * @param message The message.
	 * @returns A promise that resolves once the message is queued or passed over.
	 */
	public static observe(message: GuildMessage): Promise<void> {
		const arrival = this._take(message);

		// Watched before anything is awaited, since the update adding an embed can come at once.
		this._embeds.watch(message.id, arrival);

		return arrival.then(() => undefined);
	}

	/**
	 * Takes the media of embeds Discord added after a message arrived, such as a link's preview.
	 * Media its scan hasn't reached yet joins it, and anything later gets a scan of its own.
	 *
	 * @param message The updated message.
	 * @returns A promise that resolves once the new media is queued or passed over.
	 */
	public static async observeEmbeds(message: GuildMessage): Promise<void> {
		if (message.editedTimestamp !== null || !message.embeds.length) return;

		const added = await this._embeds.take(
			message.id,
			message.embeds,
			ConfigManager.global.detection.media.max_items
		);

		if (added?.kind !== "follow_up" || !this._jev || this._isStopped) return;

		const config = await ConfigManager.getGuildConfig(message.guildId);
		const { detection } = config.data;

		if (!isScanning(config)) return;
		if (scopeVerdict(detection.content_analysis, added.job.scope) !== "scanned") return;

		const policy = await this._mediaPolicy(config);

		// Without an alert channel, media is left alone.
		if (policy === "unset") return;

		const urls = added.job.media.media.map(item => item.url).join(" ");
		const batch = createHash("sha256").update(urls).digest("hex").slice(0, 16);

		if (!(await this._claim(message.guildId, `${message.id}:embeds:${batch}`))) return;

		// While media can't be read, only that is recorded. The text was already scanned.
		const job: ScanJob =
			policy === "ready"
				? added.job
				: { ...added.job, target: { ...added.job.target, text: "" } };

		// Later embeds may still join it.
		added.watched.job = job;
		this._start(this._jev).scheduler.enqueue(job, config.limit("jev_scans_per_minute"));
	}

	/**
	 * Drops deleted messages from the context kept for later scans, and stops watching them for
	 * late embeds.
	 *
	 * @param guildId The server.
	 * @param channelId The channel.
	 * @param messageIds The deleted messages.
	 */
	public static forget(
		guildId: Snowflake,
		channelId: Snowflake,
		messageIds: readonly Snowflake[]
	): void {
		for (const messageId of messageIds) {
			this._history.forget(channelId, messageId);
			this._embeds.forget(messageId);
			this._edits.drop(`${guildId}:${messageId}`);
			this._passed.drop(guildId, channelId, messageId);
			remember(this._gone, messageId);
		}
	}

	/**
	 * Lists the servers whose messages OpenAI checks first now.
	 *
	 * @returns The servers.
	 */
	public static gated(): string[] {
		return this._scanning?.scheduler.gated() ?? [];
	}

	/**
	 * Says how a server's scanning stands, as its moderators may be told it: its own queue, what
	 * holds it back, and what it has the means to check. Nothing says how busy other servers are.
	 *
	 * @param config The server's configuration.
	 * @returns How scanning stands.
	 */
	public static async status(config: GuildConfig): Promise<DashboardPipeline> {
		const { detection } = config.data;

		if (!detection.enabled || !detection.content_analysis.enabled) return { state: "off" };
		if (!this._jev) return { state: "unconfigured" };

		const signals = activeCustomSignals(detection, config.limit("custom_signals"));

		if (
			!isScanning(config) ||
			(!signals.length && !detection.content_analysis.filter_bypass.enabled)
		)
			return { state: "no_flow" };

		const now = new Date();
		const [alerts, scansToday, month, unlisted] = await Promise.all([
			AlertChannelManager.check(config.id, detection.alerts.webhook),
			this._scans.dailyScans(config.id, utcDay(now)),
			this._scans.monthlyTokens(config.id, utcMonth(now)),
			unlistedSkips(database, config.id)
		]);
		const images = ConfigManager.global.detection.jev.images;

		return {
			state: "on",
			...(this._scanning?.scheduler.status(config.id) ?? {
				waiting: 0,
				oldestWaitMs: null,
				gate: null,
				isPaused: false
			}),
			scansToday,
			unlisted,
			scansPerDay: config.limit("jev_scans_per_day"),
			scansPerMinute: config.limit("jev_scans_per_minute"),
			tokensThisMonth: month.tokens,
			scansThisMonth: month.scans,
			tokensPerMonth: config.limit("jev_tokens_per_month"),
			budgetResetsAt: budgetResetsAt(now),
			isScreening: this._moderation !== null,
			images: !images
				? "never"
				: alerts.status === "unset"
					? "no_alert_channel"
					: alerts.status === "paused"
						? "alert_channel_paused"
						: this._imageBreaker.allowsImages(Date.now())
							? "checked"
							: "paused",
			scanMs: Live.telemetry.scanTimes(config.id)
		};
	}

	/**
	 * Stops scanning, and records the messages still waiting as not checked.
	 *
	 * @returns A promise that resolves once they're recorded.
	 */
	public static async stop(): Promise<void> {
		this._isStopped = true;

		if (!this._scanning) return;

		clearInterval(this._scanning.timer);
		await this._scanning.scheduler.stop();

		await closeMediaService().catch(() => undefined);
	}

	/**
	 * Keeps a new message as context, and queues it when its server scans.
	 *
	 * @param message The message.
	 * @returns What's watched for late embeds, or null when the message isn't queued.
	 */
	private static async _take(message: GuildMessage): Promise<WatchedMessage | null> {
		const config = await ConfigManager.getGuildConfig(message.guildId);
		const { detection } = config.data;

		// Nothing is counted for a server with AI Auto Moderation off.
		if (detection.enabled && !message.author.bot && !message.webhookId)
			Live.telemetry.count(message.guildId, "messages", 1, message.channelId);

		if (!isScanning(config)) return null;

		const scope = messageScope(message);
		const verdict = scopeVerdict(detection.content_analysis, scope);

		// A message the server leaves out isn't read at all, even to be kept as context.
		if (verdict === "left_out") return null;

		const text = scanText(message);
		const context: ContextMessage = {
			id: message.id,
			author_id: message.author.id,
			content: text,
			attachment_urls: message.attachments.map(attachment => attachment.url)
		};

		if (verdict === "scanned")
			this._history.record({
				...context,
				channel_id: message.channelId,
				role_ids: scope.areRolesUnknown ? null : scope.roleIds
			});

		// What the channel has just been saying counts toward what's risky in it.
		const signs =
			verdict === "scanned"
				? this._pulse.message(
						{
							guildId: message.guildId,
							channelId: message.channelId,
							authorId: message.author.id,
							text: text ?? "",
							replyTo: message.messageReference?.messageId ?? null
						},
						Date.now()
					)
				: NO_SIGNS;

		if (!this._jev || this._isStopped || message.author.bot || message.webhookId) return null;

		const media = collectMedia(
			withForwardedMedia(message),
			ConfigManager.global.detection.media.max_items
		);
		const policy = hasAnyMedia(media) ? await this._mediaPolicy(config) : "unset";

		// Without a usable alert channel media is left alone, so only text is worth scanning.
		if (!text && policy !== "ready") return null;

		if (!activeCustomSignals(detection, config.limit("custom_signals")).length) {
			const bypass = await this._bypass(config, scope);

			// Nothing to ask about, and nothing that should have been checked.
			if (!bypass.check && !bypass.gaps.length) return null;
		}

		// Whether the server leaves it out can't be told, so it isn't read, and that's a gap.
		if (verdict === "unknown") {
			if (await this._claim(message.guildId, message.id))
				await this._submit(message.guildId, {
					gaps: [
						messageGap(
							{
								messageId: message.id,
								channelId: message.channelId,
								authorId: message.author.id,
								observedAt: message.createdAt,
								text: ""
							},
							MESSAGE_TEXT_INPUT,
							DetectionGapReason.Unavailable
						)
					]
				});

			return null;
		}

		if (!(await this._claim(message.guildId, message.id))) return null;

		const reference = message.messageReference;
		const rating = await this._rate(config, message, hasAnyMedia(media), signs);
		const job: ScanJob = {
			guildId: message.guildId,
			target: {
				messageId: message.id,
				channelId: message.channelId,
				authorId: message.author.id,
				observedAt: message.createdAt,
				text: text ?? ""
			},
			message: context,
			// A forward points at the message it copies, which isn't what it replies to.
			referenceId:
				reference?.type === MessageReferenceType.Forward
					? null
					: (reference?.messageId ?? null),
			media,
			backsUpImages: detection.content_analysis.image_backup && policy === "ready",
			scope,
			conditionValues: await this._conditionValues(config, message),
			screening: { withheld: null },
			spent: false,
			risk: rating.risk,
			isRouted: rating.isRouted,
			...(detection.content_analysis.sampling ? { readFor: rating.reasons } : {}),
			mayBeRescanned: detection.content_analysis.rescan_hot_channels,
			enqueuedAt: Date.now()
		};
		const { scheduler } = this._start(this._jev);

		// A heated channel has what it lately passed over looked at after all.
		if (detection.content_analysis.rescan_hot_channels && rating.isRouted)
			void this._rescanPassed(config, message.channelId).catch((error: unknown) => {
				captureError(error, "Could not scan a channel's passed-over messages.", {
					guild_id: config.id
				});
			});

		if (!this._isPicked(config, message.channelId, rating)) {
			// It isn't queued, and neither are embeds that arrive for it.
			scheduler.skip(
				job,
				DetectionGapReason.SampledOut,
				config.limit("jev_scans_per_minute")
			);

			return null;
		}

		scheduler.enqueue(job, config.limit("jev_scans_per_minute"));

		return watchedMessage(
			job,
			embedMedia(message.embeds, Number.POSITIVE_INFINITY).unchecked
		);
	}

	/**
	 * Creates the scheduler when the first message needs it.
	 *
	 * @param jev Jev's client.
	 * @returns The running scheduler.
	 */
	private static _start(jev: JevClient): Scanning {
		if (this._scanning) return this._scanning;

		const settings = ConfigManager.global.detection;
		// In this process's memory, so a restart forgets every answer.
		const answers = new ResultCache({
			lifetimeMs: settings.reuse.lifetime,
			maxEntries: settings.reuse.max_entries,
			now: () => Date.now()
		});
		const scheduler = new ScanScheduler(
			{
				maxWaitMs: settings.queue.max_wait,
				gateDepth: settings.queue.gate_depth,
				gateCooldownMs: settings.queue.gate_cooldown,
				maxConcurrency: settings.jev.max_concurrency
			},
			{
				server: guildId => this._server(guildId),
				scan: (job, server, isGated) =>
					scanMessage(job, server, isGated, {
						jev,
						moderation: this._screener,
						jevOptions: {
							model: settings.jev.model,
							timeout: settings.jev.timeout
						},
						images: {
							wanted: settings.jev.images,
							allowed: () =>
								settings.jev.images &&
								this._imageBreaker.allowsImages(Date.now()),
							rejected: message => {
								const isStopped = this._imageBreaker.rejected(Date.now());

								log.warn(
									{
										component: "content_analysis",
										guild_id: job.guildId
									},
									isStopped
										? `Jev keeps refusing requests with images, so none are sent for a while. ${message}`
										: `Jev refused a request with images. ${message}`
								);
							},
							answered: () => this._imageBreaker.answered()
						},
						mayFlagUnchecked: guildId => this._mayFlagUnchecked(guildId),
						prepareMedia: items => this._readMedia(items),
						bypass: async scanned =>
							this._bypass(
								await ConfigManager.getGuildConfig(scanned.guildId),
								scanned.scope,
								scanned.target.account !== undefined
							),
						context: scanned => this._context(scanned),
						takeAccountSlot: () =>
							this._takeAccountSlot(settings.jev.requests_per_minute),
						answers,
						takeDailyScan: async (guildId, limit, accountLimit) => {
							const day = utcDay(new Date());
							const scans = await this._scans.takeDailyScan(
								guildId,
								day,
								limit,
								accountLimit
							);

							// The sampler paces the day by this, without a read of its own. A
							// profile refused its share says nothing of the day as a whole.
							if (scans !== null || accountLimit === undefined)
								this._sampler.spent(guildId, scans ?? limit, Date.now());

							return scans === null ? null : day;
						},
						hasMonthlyTokens: async (guildId, limit) =>
							(await this._scans.monthlyTokens(guildId, utcMonth(new Date())))
								.tokens < limit,
						spendMonthlyTokens: (guildId, tokens, limit) =>
							this._spendTokens(guildId, tokens, limit).catch(
								(error: unknown) => {
									captureError(
										error,
										"Could not count a scan's AI tokens.",
										{
											guild_id: guildId
										}
									);
								}
							),
						returnDailyScan: (guildId, day, isAccount) =>
							this._scans
								.returnDailyScan(guildId, day, isAccount)
								.catch((error: unknown) => {
									captureError(
										error,
										"Could not give back a daily scan.",
										{
											guild_id: guildId
										}
									);
								}),
						submit: (guildId, observation) => this._submit(guildId, observation),
						forget: scanned => this._withhold(scanned),
						refusePictures: scanned => this._rememberWithheld(scanned),
						onAccountRefused: message =>
							this._reportSometimes(
								"account",
								new Error(message),
								"Jev refused Repaint's account. Check JEV_API_KEY and its funds."
							)
					}),
				recordGaps: (guildId, gaps) => this._submit(guildId, { gaps }),
				recordSkips: (guildId, skips) => this._recordSkips(guildId, skips),
				onSkipped: (job, reason) => {
					// Held only where the server has heated channels looked at again.
					if (
						job.mayBeRescanned &&
						!job.screening.withheld &&
						PASSABLE_REASONS.has(reason)
					)
						this._passed.add(job, Date.now());

					// A message passed over can still say something of its channel's mood.
					if (PASSABLE_REASONS.has(reason)) this._sampleMood(job);
				},
				onScanned: (job, tookMs) => {
					Live.telemetry.count(
						job.guildId,
						"scanned",
						1,
						job.target.account ? undefined : job.target.channelId
					);
					Live.telemetry.scanTook(job.guildId, tookMs);
					this._sampleMood(job);
				},
				onError: (error, guildId) =>
					captureError(error, "Could not scan content.", { guild_id: guildId }),
				now: () => Date.now()
			}
		);
		const timer = setInterval(() => {
			const now = Date.now();

			scheduler.tick();
			this._pulse.sweep(now);
			this._passed.sweep(now);

			for (const edit of this._edits.due(now))
				void this._rescanEdit(edit).catch((error: unknown) => {
					captureError(error, "Could not scan an edited message.", {
						guild_id: edit.message.guildId
					});
				});
		}, TICK_MS);

		timer.unref();
		log.info({ component: "content_analysis" }, "Content scanning started.");
		this._scanning = { scheduler, timer };

		return this._scanning;
	}

	/**
	 * Reads what scanning needs of a server.
	 *
	 * @param guildId The server.
	 * @returns What it checks for and its limits, or null when there's nothing to scan for.
	 */
	private static async _server(guildId: string): Promise<ScanServer | null> {
		const config = await ConfigManager.getGuildConfig(guildId);
		const { detection } = config.data;

		if (!isScanning(config)) return null;

		const signals = activeCustomSignals(detection, config.limit("custom_signals"));
		const { filter_bypass } = detection.content_analysis;
		const isAsking = detection.content_analysis.custom_signals.some(
			signal => signal.enabled && signal.only_when_asked
		);
		const question = (asked: string): ScanAsks => {
			const signal = askableSignal(detection, asked, config.limit("custom_signals"));

			return {
				signals: signal ? [signal] : [],
				isBypassAsked: false,
				media: "no",
				unread: []
			};
		};

		const profileSignals = accountSignals(detection, config.limit("custom_signals"));
		const profile = (job: ScanJob): ScanAsks => ({
			signals: profileSignals,
			// Blocked terms are looked for in names, not inside pictures.
			isBypassAsked: filter_bypass.enabled && job.target.text !== "",
			media: job.media.media.length ? "yes" : "no",
			unread: []
		});

		return signals.length ||
			filter_bypass.enabled ||
			isAsking ||
			((profileSignals.length || filter_bypass.enabled) &&
				activeSurfaces(detection).length)
			? {
					signals,
					bypass: filter_bypass.enabled ? filter_bypass : null,
					media: await this._mediaPolicy(config),
					reusesResults: detection.content_analysis.reuse_results,
					backsUpImages: detection.content_analysis.image_backup,
					gateSensitivity: detection.content_analysis.gate_sensitivity,
					// A profile is in no channel, so only its member's roles can leave it out.
					leavesOut: job =>
						(job.target.account
							? authorVerdict(detection.content_analysis, job.scope.roleIds)
							: scopeVerdict(detection.content_analysis, job.scope)) !==
						"scanned",
					asks: (job: ScanJob): ScanAsks => {
						if (job.asked) return question(job.asked);
						if (job.target.account) return profile(job);
						if (hasScanConditions(detection.content_analysis))
							return askedChecks(detection.content_analysis, signals, job);

						return { signals, isBypassAsked: true, media: "yes", unread: [] };
					},
					scansPerMinute: config.limit("jev_scans_per_minute"),
					scansPerDay: config.limit("jev_scans_per_day"),
					tokensPerMonth: config.limit("jev_tokens_per_month")
				}
			: null;
	}

	/**
	 * Gathers what the server's scan conditions read about a message's author and channel, as it
	 * arrives. What can't be read is left out, and so unknown.
	 *
	 * @param config The server's configuration.
	 * @param message The message.
	 * @returns The values, or undefined when no condition reads any.
	 */
	private static async _conditionValues(
		config: GuildConfig,
		message: GuildMessage
	): Promise<Record<string, unknown> | undefined> {
		const reads = scanConditionReads(scanConditions(config.data.detection.content_analysis));

		if (!reads.size) return undefined;

		const activeInfractions = reads.has("member.active_infractions")
			? await this._countInfractions(message.guildId, message.author.id)
			: null;

		const member = message.member;
		const category = categoryOf(message.channelId, cachedChannel);

		return {
			...memberValues(
				message.author.id,
				{
					isMember: member ? true : null,
					joinedAt: member?.joinedAt?.getTime() ?? null,
					roleIds: member?.roles ?? null,
					activeInfractions
				},
				message.createdAt
			),
			"channel.id": message.channelId,
			...(category === undefined ? {} : { "channel.category_id": category ?? "" })
		};
	}

	/**
	 * Counts a member's infractions that haven't expired, for scan conditions. A count is held a
	 * while, so a busy channel doesn't count them again with every message.
	 *
	 * @param guildId The server.
	 * @param memberId The member.
	 * @returns The count, or null where it can't be read.
	 */
	private static _countInfractions(guildId: string, memberId: string): Promise<number | null> {
		const key = `${guildId}:${memberId}`;
		const now = Date.now();
		const held = this._infractionCounts.get(key);

		if (held && held.until > now) return held.count;

		const count = countActiveInfractions(database, guildId, [memberId], new Date())
			.then(counts => counts.get(memberId) ?? null)
			.catch((error: unknown) => {
				this._infractionCounts.delete(key);
				this._reportSometimes(
					"condition_infractions",
					error,
					"Could not count infractions for a scan condition."
				);

				return null;
			});

		this._infractionCounts.delete(key);
		this._infractionCounts.set(key, { until: now + COUNT_HELD_MS, count });

		const oldest = this._infractionCounts.keys().next();

		if (this._infractionCounts.size > MAX_HELD_COUNTS && !oldest.done)
			this._infractionCounts.delete(oldest.value);

		return count;
	}

	/**
	 * Gets whether a server's media may be scanned: only with a usable alert channel, since only an
	 * age-restricted channel may show flagged media. A channel that's set and can't be used goes in
	 * the Error Log.
	 *
	 * @param config The server's configuration.
	 * @returns Whether media may be scanned.
	 */
	private static async _mediaPolicy(config: GuildConfig): Promise<MediaPolicy> {
		const { webhook } = config.data.detection.alerts;
		const state = await AlertChannelManager.check(config.id, webhook);

		if (state.status !== "paused") return state.status;

		if (this._isDue(`alert_channel:${config.id}`))
			BotErrorManager.record({
				code: "detection_alert_channel",
				guildId: config.id,
				operation: "Check a message's media.",
				channelId: webhook?.channel_id
			});

		return "paused";
	}

	/**
	 * Asks the media service for a message's frames.
	 *
	 * @param items The media.
	 * @returns The frames, or why there are none.
	 */
	private static _readMedia(items: readonly MediaReference[]): Promise<PreparedMedia> {
		const settings = ConfigManager.global.detection.media;

		return readMedia(
			items,
			{
				maxBytes: settings.max_bytes,
				maxFrames: settings.max_frames,
				maxFramesTotal: settings.max_frames_per_scan,
				maxEdge: settings.max_edge,
				itemTimeoutMs: Math.min(60_000, Math.max(1_000, settings.timeout))
			},
			{
				send: async request => (await mediaService()).frames(request)
			}
		);
	}

	/**
	 * Works out what Filter bypass checks a message for, from its own server's dictionaries and
	 * AutoMod rules only.
	 *
	 * @param config The server's configuration.
	 * @param scope Where the message was sent and by whom.
	 * @returns The question to ask, and what couldn't be checked.
	 */
	private static async _bypass(
		config: GuildConfig,
		scope: MessageScope,
		isProfile = false
	): Promise<BypassResolution> {
		const settings: FilterBypassSettings =
			config.data.detection.content_analysis.filter_bypass;
		const { dictionaries } = config.data;
		const words = readDictionaries(dictionaries, settings.word_dictionaries, "Words");
		const patterns = readDictionaries(
			dictionaries,
			settings.pattern_dictionaries,
			"Patterns"
		);
		const rules =
			settings.enabled && settings.use_automod_rules
				? await this._rules.get(config.id)
				: null;
		const resolution = resolveBypass(
			settings,
			{
				words: words.entries,
				patterns: patterns.entries,
				isMissing: words.missing.length > 0 || patterns.missing.length > 0
			},
			rules,
			scope,
			ConfigManager.global.detection.jev.bypass_characters,
			isProfile
		);

		if (resolution.omitted && this._isDue(`blocked_terms:${config.id}`))
			BotErrorManager.record({
				code: "detection_blocked_terms",
				guildId: config.id,
				operation: "Check messages for Filter bypass."
			});

		return resolution;
	}

	/**
	 * Gathers what surrounds a message, leaving out anything whose content was withheld and
	 * anything the server's settings keep from being read, whenever it was written.
	 *
	 * @param job The message.
	 * @returns Its reply chain, the channel's earlier messages, and earlier flagged content.
	 */
	private static async _context(job: ScanJob): Promise<MessageContext> {
		const { guildId, target } = job;

		// A profile has no conversation around it.
		if (target.account)
			return { replyChain: [], recent: [], earlierFlagged: [], isProfile: true };
		const config = await ConfigManager.getGuildConfig(guildId);
		const settings = config.data.detection.content_analysis;
		const limits = settings.context;
		const replyChain: ContextMessage[] = [];
		let referenceId = job.referenceId;
		// Each author is looked up once a scan, since a conversation repeats them.
		const looked = new Map<string, Promise<boolean>>();
		const isReadable = (authorId: string, channelId: string | null): Promise<boolean> => {
			const key = `${authorId}:${channelId}`;
			const known = looked.get(key);

			if (known) return known;

			const answer = this._isReadable(guildId, settings, authorId, channelId);

			looked.set(key, answer);

			return answer;
		};

		// A reply left out still counts toward how far the chain is followed.
		for (let followed = 0; referenceId && followed < limits.reply_chain; followed++) {
			// The cache only ever answers for this server.
			const message = await MessageManager.get(guildId, referenceId);

			if (!message || message.deleted) break;

			if (await isReadable(message.author_id, message.channel_id))
				replyChain.push(message);

			referenceId = message.reference_id;
		}

		// Recent messages are judged by their authors' roles as they arrived.
		const recent = limits.recent_messages
			? this._history
					.before(target.channelId, target.messageId, Number.MAX_SAFE_INTEGER)
					.filter(
						entry =>
							channelVerdict(settings, channelChain(entry.channel_id)) ===
								"scanned" &&
							authorVerdict(settings, entry.role_ids ?? null) === "scanned"
					)
					.slice(-limits.recent_messages)
			: [];
		const [withheld, earlierFlagged] = await Promise.all([
			this._scans.withheldMessageIds(
				guildId,
				[...replyChain, ...recent].map(message => message.id)
			),
			this._scans.earlierFlagged({
				guildId,
				memberId: target.authorId,
				channelId: target.channelId,
				excludeMessageId: target.messageId,
				since: retentionCutoffs(new Date(), config.limit("signal_retention_days"))
					.content,
				limit: limits.earlier_flagged,
				isReadable: ({ authorId, channelId }) => isReadable(authorId, channelId)
			})
		]);
		const isKept = (message: ContextMessage): boolean => !withheld.has(message.id);

		return {
			replyChain: replyChain.filter(isKept),
			recent: recent.filter(isKept),
			earlierFlagged,
			limits: { characters: limits.characters, earlierFlagged: limits.earlier_flagged }
		};
	}

	/**
	 * Checks whether an older message may be sent as context under the server's settings as they
	 * are now. Its author's roles are looked up as they are now too, and someone who left holds
	 * none.
	 *
	 * @param guildId The server.
	 * @param settings Its limits on what's scanned.
	 * @param authorId The message's author.
	 * @param channelId The message's channel, if known.
	 * @returns Whether it may be read. A failed lookup leaves it out.
	 */
	private static async _isReadable(
		guildId: string,
		settings: ScopeSettings,
		authorId: string,
		channelId: string | null
	): Promise<boolean> {
		const isListed = settings.include_channels.length || settings.exclude_channels.length;

		if (
			isListed &&
			(!channelId || channelVerdict(settings, channelChain(channelId)) !== "scanned")
		)
			return false;
		if (!settings.immune_roles.length) return true;

		try {
			const member = await findMember(guildId, authorId);

			return authorVerdict(settings, member?.roles ?? []) === "scanned";
		} catch (error) {
			if (this._isDue("context_member"))
				captureError(error, "Could not look up an author's roles.", {
					guild_id: guildId
				});

			return false;
		}
	}

	/**
	 * Checks whether a server may be told of one more image nothing could check, and counts it.
	 *
	 * @param guildId The server.
	 * @returns Whether it may.
	 */
	private static _mayFlagUnchecked(guildId: string): boolean {
		const now = Date.now();
		let hour = this._unchecked.get(guildId);

		if (!hour || now >= hour.until) {
			// Hours that ended are dropped here, so the map holds only servers told lately.
			for (const [id, { until }] of this._unchecked)
				if (now >= until) this._unchecked.delete(id);

			hour = { until: now + 60 * 60_000, count: 0 };
			this._unchecked.set(guildId, hour);
		}

		if (hour.count >= UNCHECKED_PER_HOUR) return false;

		hour.count += 1;

		return true;
	}

	/**
	 * Submits what AI Auto Moderation found.
	 *
	 * @param guildId The server.
	 * @param observation The signals and gaps.
	 * @returns A promise that resolves once they're stored.
	 */
	private static _submit(
		guildId: string,
		observation: { readonly signals?: SignalInput[]; readonly gaps?: GapInput[] }
	): Promise<unknown> {
		const submitted = DetectionManager.submit(
			guildId,
			{ source: SignalSource.Content },
			observation
		);

		// What was newly stored counts toward its channel's surge and its share of sampled scans.
		// Failing is the caller's.
		void submitted.then(
			result => {
				const channels = (observation.signals ?? []).flatMap((signal, index) => {
					const status = result.signals[index]?.status;

					return signal.channelId &&
						(status === "stored" || status === "stored_without_content")
						? [signal.channelId]
						: [];
				});

				for (const channelId of channels) this._sampler.flagged(guildId, channelId);

				RiskManager.contentFlagged(guildId, channels);
			},
			() => undefined
		);

		return submitted;
	}

	/**
	 * Claims a message, so two workers briefly sharing a shard don't both pay to scan it. Without
	 * Redis the message is still scanned: a retry key keeps it from counting twice.
	 *
	 * @param guildId The server.
	 * @param messageId The message.
	 * @returns Whether this worker claimed it.
	 */
	private static async _claim(
		guildId: string,
		messageId: string,
		claimMs = CLAIM_MS
	): Promise<boolean> {
		try {
			const claimed = await gatewayRedis.set(
				`repaint:detection:scan:${guildId}:${messageId}`,
				"1",
				"PX",
				claimMs,
				"NX"
			);

			return claimed === "OK";
		} catch (error) {
			this._reportSometimes("claim", error, "Could not claim a message to scan.");

			return true;
		}
	}

	/**
	 * Takes one request from the limit every worker shares on Repaint's Jev account.
	 *
	 * @param perMinute The account's requests per minute.
	 * @returns Zero when one was taken, or how long until the next minute, in milliseconds.
	 */
	private static async _takeAccountSlot(perMinute: number): Promise<number> {
		const now = Date.now();
		const key = `repaint:detection:jev:${Math.floor(now / 60_000)}`;

		try {
			const used = await gatewayRedis.incr(key);

			if (used === 1) await gatewayRedis.pexpire(key, 120_000);

			return used > perMinute ? 60_000 - (now % 60_000) : 0;
		} catch (error) {
			// Jev enforces its own limit too, and answers with how long to wait.
			this._reportSometimes("account_limit", error, "Could not count a Jev request.");

			return 0;
		}
	}

	/**
	 * Reports a failure that would otherwise repeat for every message, at most so often.
	 *
	 * @param key Which failure it is.
	 * @param error What went wrong.
	 * @param message The report's message.
	 */
	/**
	 * Rates how risky a message is, so riskier ones are scanned first: what its channel has just
	 * been saying, whether it calls a reviewer, its media, how new its author is, and whether
	 * reviewers confirmed cases about them lately.
	 *
	 * @param config The server's configuration.
	 * @param message The message.
	 * @param hasMedia Whether it has media.
	 * @param signs What its channel has just been doing.
	 * @returns Its risk, and whether it reaches Jev while the gate holds others back.
	 */
	private static async _rate(
		config: GuildConfig,
		message: GuildMessage,
		hasMedia: boolean,
		signs: ChannelSigns
	): Promise<Rating> {
		const scanning = config.data.detection.content_analysis;

		this._priorities ??= new Priorities(database, () => Date.now());

		const verdicts = await this._priorities
			.read(config.id, {
				threshold: scanning.priority_threshold,
				halfLifeDays: scanning.priority_half_life_days
			})
			.catch((error: unknown) => {
				this._reportSometimes("priority", error, "Could not read priority members.");

				return NO_VERDICTS;
			});
		const reviewerRoles = config.data.detection.reviewer_roles;
		// Only who's held: a member who isn't cached counts as nobody in particular.
		const mentionsModerator =
			message.mentionRoleIds.some(role => reviewerRoles.includes(role)) ||
			message.mentions.some(user => {
				const member = client.state.members.get(`${config.id}:${user.id}`);

				return member ? canReviewCases(member, config) : false;
			});
		const joined = message.member?.joinedAt?.getTime();
		const isPriority = verdicts.isPriority(message.author.id, message.channelId);
		const rated = rateMessage({
			hasMedia,
			mentionsModerator,
			signs,
			isPeaking: PeakManager.active(config.id).some(
				peak => peak.channelId === message.channelId
			),
			joinedMsAgo: joined ? Date.now() - joined : null,
			isPriority
		});

		return { ...rated, isPriority, falseShare: verdicts.falseShare(message.channelId) };
	}

	/**
	 * Decides whether sampling picks a message. Without sampling, every message is picked.
	 *
	 * @param config The server's configuration.
	 * @param channelId The message's channel.
	 * @param rating How the message was rated.
	 * @returns Whether it's scanned.
	 */
	private static _isPicked(config: GuildConfig, channelId: string, rating: Rating): boolean {
		if (!config.data.detection.content_analysis.sampling) {
			this._sampler.forget(config.id);

			return true;
		}

		return this._sampler.pick(
			{
				guildId: config.id,
				channelId,
				risk: rating.risk,
				isPriority: rating.isPriority,
				falseShare: rating.falseShare
			},
			{
				perMinute: config.limit("jev_scans_per_minute"),
				perDay: config.limit("jev_scans_per_day")
			},
			Date.now()
		);
	}

	/**
	 * Lists what each busy channel posts and what sampling scans of it.
	 *
	 * @param config The server's configuration.
	 * @returns The channels, or none without sampling.
	 */
	public static shares(config: GuildConfig): ChannelShare[] {
		return config.data.detection.content_analysis.sampling
			? this._sampler.shares(config.id)
			: [];
	}

	/**
	 * Notes a quick edit, which raises the risk of what follows it in its channel.
	 *
	 * @param message The edited message.
	 */
	public static async observeEdit(
		message: GuildMessage,
		previous: GuildMessage | null
	): Promise<void> {
		if (this._isQuickEdit(message))
			this._pulse.edited(message.guildId, message.channelId, Date.now());

		if (!this._jev || this._isStopped || message.author.bot || message.webhookId) return;

		const config = await ConfigManager.getGuildConfig(message.guildId);

		if (!isScanning(config) || !config.data.detection.content_analysis.rescan_edits) return;

		// The scheduler's timer is what comes back for an edit that has to wait.
		this._start(this._jev);

		const edit = this._edits.offer(
			`${message.guildId}:${message.id}`,
			{ message, before: previous ? scanText(previous) : null },
			Date.now()
		);

		if (edit) await this._rescanEdit(edit);
	}

	/**
	 * Asks Jev one custom signal about a case's flagged messages and its member's recent ones, as a
	 * flow's level asked. Everything that keeps a message from being scanned keeps it from being
	 * asked about, and OpenAI is asked first.
	 *
	 * @param action The question.
	 * @param detectionCase Its case.
	 * @returns How it went.
	 */
	public static async ask(
		action: DetectionAction,
		detectionCase: DetectionCase
	): Promise<ActionOutcome> {
		const skipped = (errorCode: string): ActionOutcome => ({
			ok: false,
			errorCode,
			isSkipped: true
		});

		if (detectionCase.status !== DetectionCaseStatus.Open) return skipped("case_closed");

		const config = await ConfigManager.getGuildConfig(action.guild_id);

		if (!this._jev || this._isStopped || !isScanning(config)) return skipped("scanning_off");

		const params = AskJevStepSchema.safeParse({
			type: "AskJev",
			...readParams(action.params)
		});
		const signal = params.success
			? askableSignal(
					config.data.detection,
					params.data.signal,
					config.limit("custom_signals")
				)
			: undefined;

		if (!params.success || !signal) return skipped("signal_off");

		const messages = await this._askable(
			config,
			detectionCase,
			customSignalKindName(signal.id)
		);
		const { scheduler } = this._start(this._jev);
		let queued = 0;

		for (const { message, scope } of messages) {
			if (queued >= params.data.messages) break;
			if (
				!(await this._limits.open(
					config.id,
					`${message.id}:ask:${signal.id}`,
					CLAIM_MS
				))
			)
				continue;
			if (!(await this._takeRescan(config, message.authorId))) continue;

			scheduler.enqueue(
				askedJob(config.id, message, scope, signal.id),
				config.limit("jev_scans_per_minute")
			);
			queued += 1;
		}

		return queued ? { ok: true } : skipped("nothing_to_ask");
	}

	/**
	 * Lists the messages a case's question may cover: its flagged messages and its member's recent
	 * ones, the newest first, leaving out any withheld, gone, already answered, or out of scope.
	 *
	 * @param config The server's configuration.
	 * @param detectionCase The case.
	 * @param kind The custom signal's kind.
	 * @returns The messages, with where each is.
	 */
	private static async _askable(
		config: GuildConfig,
		detectionCase: DetectionCase,
		kind: string
	): Promise<{ message: AskableMessage; scope: MessageScope }[]> {
		const guildId = config.id;
		const settings = config.data.detection.content_analysis;
		const candidates = await this._askCandidates(config, detectionCase);
		const ids = [...candidates.keys()];
		const [withheld, found] = await Promise.all([
			this._scans.withheldMessageIds(guildId, ids),
			this._scans.messagesFound(guildId, ids, kind)
		]);
		const askable: { message: AskableMessage; scope: MessageScope }[] = [];
		const roles = new Map<string, readonly string[]>();
		const newest = [...candidates.values()].sort(
			(first, second) => second.createdAt.getTime() - first.createdAt.getTime()
		);

		for (const message of newest) {
			const { id, authorId, channelId } = message;

			if (withheld.has(id) || found.has(id) || this._held.has(id) || this._gone.has(id))
				continue;
			if (!(await this._isReadable(guildId, settings, authorId, channelId))) continue;

			if (settings.immune_roles.length && !roles.has(authorId))
				roles.set(authorId, (await findMember(guildId, authorId))?.roles ?? []);

			askable.push({
				message,
				scope: {
					...channelChain(channelId),
					roleIds: [...(roles.get(authorId) ?? [])],
					areRolesUnknown: false
				}
			});
		}

		return askable;
	}

	/**
	 * Gathers a case's flagged messages and its member's recent ones, still kept.
	 *
	 * @param config The server's configuration.
	 * @param detectionCase The case.
	 * @returns The messages, by ID.
	 */
	private static async _askCandidates(
		config: GuildConfig,
		detectionCase: DetectionCase
	): Promise<Map<string, AskableMessage>> {
		const since = retentionCutoffs(new Date(), config.limit("signal_retention_days")).content;
		const flagged = await this._scans.caseMessages(config.id, detectionCase.id, since);
		const member = detectionCase.member_id;
		const recent = member
			? await MessageManager.searchByAuthor({
					guildId: config.id,
					authorIds: [member],
					channelIds: [],
					beforeId: null,
					afterId: null,
					limit: ASKED_CANDIDATES
				})
			: [];
		const candidates = new Map(flagged.map(message => [message.id, message]));

		for (const message of recent)
			if (
				!message.deleted &&
				message.content &&
				message.created_at >= since &&
				!candidates.has(message.id)
			)
				candidates.set(message.id, {
					id: message.id,
					authorId: message.author_id,
					channelId: message.channel_id,
					text: message.content,
					createdAt: message.created_at,
					referenceId: message.reference_id
				});

		return candidates;
	}

	/**
	 * Queues a member's changed names and tag to be scanned, within the share of scans profiles
	 * may take. Only custom signals that read accounts are asked.
	 *
	 * @param config The server's configuration.
	 * @param member The member.
	 * @param changed What changed.
	 * @returns A promise that resolves once it's queued or passed over.
	 */
	public static async scanAccount(
		config: GuildConfig,
		member: ProfiledMember,
		changed: AccountText
	): Promise<void> {
		if (!this.readsProfiles(config)) return;

		await this._queueProfile(config, member, changed, {
			text: changed.text,
			media: { media: [], unchecked: 0 }
		});
	}

	/**
	 * Queues a member's changed pictures to be scanned, under the media rules: only with an alert
	 * channel, and a paused one leaves them unread.
	 *
	 * @param config The server's configuration.
	 * @param member The member.
	 * @param changed What changed.
	 * @returns A promise that resolves once it's queued or passed over.
	 */
	public static async scanAccountPictures(
		config: GuildConfig,
		member: ProfiledMember,
		changed: AccountPictures
	): Promise<void> {
		// Blocked terms aren't looked for in pictures, so only custom signals read them.
		if (!this.readsProfiles(config) || !this._hasAccountSignals(config)) return;

		const policy = await this._mediaPolicy(config);

		// Without an alert channel media is left alone, which each case notes.
		if (policy === "unset") return;

		if (policy === "paused") {
			await this._submit(config.id, {
				gaps: [
					{
						subject: { type: DetectionSubjectType.Member, id: member.id },
						memberId: member.id,
						input: ACCOUNT_IMAGES_INPUT,
						reason: DetectionGapReason.Unavailable
					}
				]
			});
			return;
		}

		await this._queueProfile(config, member, changed, {
			text: "",
			media: {
				media: changed.urls.map(url => ({
					url,
					source: "profile" as const,
					size: null
				})),
				unchecked: changed.unread
			}
		});
	}

	/**
	 * Checks whether a server's profiles would be asked anything.
	 *
	 * @param config The server's configuration.
	 * @returns Whether they would.
	 */
	public static readsProfiles(config: GuildConfig): boolean {
		return (
			this._jev !== null &&
			!this._isStopped &&
			isScanning(config) &&
			(this._hasAccountSignals(config) ||
				config.data.detection.content_analysis.filter_bypass.enabled)
		);
	}

	/**
	 * Checks whether a custom signal reads profiles.
	 *
	 * @param config The server's configuration.
	 * @returns Whether one does.
	 */
	private static _hasAccountSignals(config: GuildConfig): boolean {
		return accountSignals(config.data.detection, config.limit("custom_signals")).length > 0;
	}

	/**
	 * Queues what's read of a profile, claimed for one worker and keyed so the same value counts
	 * once.
	 *
	 * @param config The server's configuration.
	 * @param member The member.
	 * @param changed What's read.
	 * @param read The text and media sent.
	 * @returns A promise that resolves once it's queued or passed over.
	 */
	private static async _queueProfile(
		config: GuildConfig,
		member: ProfiledMember,
		changed: AccountReading,
		read: { readonly text: string; readonly media: CollectedMedia }
	): Promise<void> {
		const jev = this._jev;
		const { detection } = config.data;

		if (!jev) return;
		// Another worker may hear of the same change while shards are handed over.
		if (
			!(await this._claim(
				config.id,
				`account:${member.id}:${changed.key}`,
				ACCOUNT_CLAIM_MS
			))
		)
			return;

		const now = new Date();
		const renewable = await this._scans.reviewedAccountKinds(
			config.id,
			member.id,
			changed.key
		);

		this._start(jev).scheduler.enqueue(
			{
				guildId: config.id,
				target: {
					messageId: "",
					channelId: "",
					authorId: member.id,
					observedAt: now,
					text: read.text,
					account: { surfaces: changed.surfaces, key: changed.key },
					renews: { kinds: renewable, at: now.getTime() }
				},
				message: {
					id: `account:${member.id}`,
					author_id: member.id,
					content: read.text,
					attachment_urls: read.media.media.map(item => item.url)
				},
				referenceId: null,
				media: read.media,
				scope: {
					channelIds: [],
					isChainBroken: false,
					roleIds: [...member.roles],
					areRolesUnknown: false
				},
				screening: { withheld: null },
				spent: false,
				risk: ACCOUNT_RISK,
				accountShare: detection.account_content.scan_share_percent,
				accountValues: changed.values,
				reusesAccountImages: detection.account_content.reuse_images,
				enqueuedAt: Date.now()
			},
			config.limit("jev_scans_per_minute")
		);
	}

	/**
	 * Checks whether a message was edited soon after it was posted.
	 *
	 * @param message The message.
	 * @returns Whether it was.
	 */
	private static _isQuickEdit(message: GuildMessage): boolean {
		const edited = message.editedTimestamp;

		return edited !== null && edited - message.createdTimestamp <= QUICK_EDIT_MS;
	}

	/**
	 * Scans an edited message's new text, where the server asks, the text changed, it wasn't
	 * withheld before, and the limits allow. A finding every case let go of is reported afresh.
	 *
	 * @param edit The edit.
	 * @returns A promise that resolves once it's queued or passed over.
	 */
	private static async _rescanEdit({ message, before }: Edit): Promise<void> {
		const config = await ConfigManager.getGuildConfig(message.guildId);
		const scanning = config.data.detection.content_analysis;
		const edited = message.editedTimestamp;

		if (!this._jev || this._isStopped || edited === null) return;
		if (!isScanning(config) || !scanning.rescan_edits) return;

		const scope = messageScope(message);
		const text = scanText(message);
		const kept = this._history.find(message.channelId, message.id);

		if (scopeVerdict(scanning, scope) !== "scanned") return;
		// What was last read of it says whether anything changed. Where nothing is held of it,
		// it counts as changed.
		if (!text || text === (kept ? kept.content : before)) return;
		if (this._held.has(message.id)) return;
		if ((await this._scans.withheldMessageIds(config.id, [message.id])).has(message.id))
			return;
		if (!(await this._hasChecks(config, scope))) return;
		if (!(await this._limits.open(config.id, `${message.id}:edit:${edited}`, CLAIM_MS)))
			return;
		if (!(await this._limits.open(config.id, `${message.id}:minute`, EDIT_WINDOW_MS - 1_000)))
			return;
		if (!(await this._takeRescan(config, message.author.id))) return;

		const context: ContextMessage = {
			id: message.id,
			author_id: message.author.id,
			content: text,
			attachment_urls: message.attachments.map(attachment => attachment.url)
		};

		this._history.replace({
			...context,
			channel_id: message.channelId,
			role_ids: scope.areRolesUnknown ? null : scope.roleIds
		});

		const rating = await this._rate(config, message, false, {
			...NO_SIGNS,
			isEdited: this._isQuickEdit(message)
		});
		const renewable = await this._scans.reviewedKinds(config.id, message.id);
		const reference = message.messageReference;

		this._start(this._jev).scheduler.enqueue(
			{
				guildId: config.id,
				target: {
					messageId: message.id,
					channelId: message.channelId,
					authorId: message.author.id,
					observedAt: new Date(edited),
					text,
					renews: { kinds: renewable, at: edited }
				},
				message: context,
				referenceId:
					reference?.type === MessageReferenceType.Forward
						? null
						: (reference?.messageId ?? null),
				// An edit can't add files, and its links' embeds aren't read again.
				media: { media: [], unchecked: 0 },
				scope,
				conditionValues: await this._conditionValues(config, message),
				screening: { withheld: null },
				spent: false,
				risk: rating.risk,
				isRouted: rating.isRouted,
				...(scanning.sampling ? { readFor: rating.reasons } : {}),
				isRescan: true,
				enqueuedAt: Date.now()
			},
			config.limit("jev_scans_per_minute")
		);
	}

	/**
	 * Checks whether a message would be asked anything: a custom signal, or Filter bypass.
	 *
	 * @param config The server's configuration.
	 * @param scope Where the message is.
	 * @returns Whether it would.
	 */
	private static async _hasChecks(config: GuildConfig, scope: MessageScope): Promise<boolean> {
		if (activeCustomSignals(config.data.detection, config.limit("custom_signals")).length)
			return true;

		const bypass = await this._bypass(config, scope);

		return Boolean(bypass.check) || bypass.gaps.length > 0;
	}

	/**
	 * Takes one of a member's rescans for the day.
	 *
	 * @param config The server's configuration.
	 * @param memberId The member.
	 * @returns Whether one was left.
	 */
	private static _takeRescan(config: GuildConfig, memberId: string): Promise<boolean> {
		return this._limits.takeMember(
			config.id,
			memberId,
			utcDay(new Date()),
			config.data.detection.content_analysis.rescans_per_member
		);
	}

	/**
	 * Scans what a heated channel lately passed over, once every few minutes at most.
	 *
	 * @param config The server's configuration.
	 * @param channelId The channel.
	 * @returns A promise that resolves once they're queued.
	 */
	private static async _rescanPassed(config: GuildConfig, channelId: string): Promise<void> {
		if (!this._passed.has(config.id, channelId, Date.now())) return;
		if (!(await this._limits.open(config.id, `${channelId}:hot`, HOT_WINDOW_MS))) return;

		const jobs = this._passed.take(config.id, channelId, Date.now());
		const withheld = await this._scans.withheldMessageIds(
			config.id,
			jobs.map(job => job.target.messageId)
		);

		for (const job of jobs) {
			const { messageId, authorId } = job.target;

			if (withheld.has(messageId) || this._held.has(messageId) || !this._jev) continue;
			// Its own claim: the one it arrived under still holds.
			if (!(await this._limits.open(config.id, `${messageId}:passed`, CLAIM_MS))) continue;
			if (!(await this._takeRescan(config, authorId))) continue;

			// Off the list of those not scanned, before what it finds can open a case.
			await DetectionManager.unskip(config.id, [
				{ messageId, memberId: authorId, channelId }
			]);
			this._start(this._jev).scheduler.enqueue(
				{
					...job,
					screening: { withheld: null },
					spent: false,
					spentOn: undefined,
					started: false,
					isLate: false,
					isRouted: true,
					isRescan: true,
					mayBeRescanned: false,
					enqueuedAt: Date.now()
				},
				config.limit("jev_scans_per_minute")
			);
		}
	}

	/**
	 * Forgets a message whose content was withheld: it's never context or scanned again.
	 *
	 * @param job The message's scan.
	 */
	private static _withhold(job: ScanJob): void {
		const { channelId, messageId, account } = job.target;

		// A profile value withheld is kept as such, so it's never sent again.
		if (account) {
			if (job.screening.withheld) this._rememberWithheld(job);

			return;
		}

		this._history.forget(channelId, messageId);
		this._passed.drop(job.guildId, channelId, messageId);

		if (job.screening.withheld) remember(this._held, messageId);
	}

	/**
	 * Remembers a profile's values as withheld, so they're never sent again.
	 *
	 * @param job The profile's scan.
	 */
	private static _rememberWithheld(job: ScanJob): void {
		void import("@lib/detection/managers/AccountManager.js")
			.then(({ AccountManager: accounts }) =>
				accounts.store.withhold(job.guildId, job.accountValues ?? [])
			)
			.catch((error: unknown) => {
				captureError(error, "Could not remember a withheld profile value.", {
					guild_id: job.guildId
				});
			});
	}

	/**
	 * Considers a message for its channel's mood, where the server asks and a flow hears it.
	 *
	 * @param job The message's scan.
	 * @returns A promise that resolves once it's scored or passed over.
	 */
	private static async _considerMood(job: ScanJob): Promise<void> {
		// A follow-up and a passed-over message taken up again were considered the first time.
		if (job.isFollowUp || job.target.account || (job.isRescan && !job.target.renews)) return;

		const config = await ConfigManager.getGuildConfig(job.guildId);
		const { detection } = config.data;
		const check = detection.risk_analysis.hostile_channel;

		if (!check.enabled || !isScanning(config)) return;
		if (!hearsRiskCheck(detection, "hostile_channel", config.limit("detection_flows")))
			return;
		if (scopeVerdict(detection.content_analysis, job.scope) !== "scanned") return;

		await this._sentiment.consider(job, check.samples_per_minute);
	}

	/**
	 * Considers a message for its channel's mood in the background.
	 *
	 * @param job The message's scan.
	 */
	private static _sampleMood(job: ScanJob): void {
		void this._considerMood(job).catch((error: unknown) => {
			captureError(error, "Could not sample a channel's mood.", { guild_id: job.guildId });
		});
	}

	/**
	 * Gets what samples channels' moods.
	 *
	 * @returns The sampler.
	 */
	private static get _sentiment(): Sentiment {
		this._mood ??= new Sentiment({
			moderation: this._moderation,
			takeShare: () => this._takeSentimentShare(),
			withhold: job => this._withhold(job),
			scored: (job, score) =>
				RiskManager.moodSampled(job.guildId, job.target.channelId, score),
			isKept: job =>
				!this._gone.has(job.target.messageId) && !this._held.has(job.target.messageId),
			now: () => Date.now()
		});

		return this._mood;
	}

	/**
	 * Gets OpenAI for the scanner, telling the mood sampler of each answer, so a limit pauses it.
	 *
	 * @returns OpenAI, or null where it isn't set up.
	 */
	private static get _screener(): Pick<
		ModerationClient,
		"moderateText" | "moderateImage"
	> | null {
		const moderation = this._moderation;

		if (!moderation) return null;

		const heard = async (answer: Promise<ModerationOutcome>): Promise<ModerationOutcome> => {
			const outcome = await answer;

			this._sentiment.heard(outcome);

			return outcome;
		};

		return {
			moderateText: text => heard(moderation.moderateText(text)),
			moderateImage: jpeg => heard(moderation.moderateImage(jpeg))
		};
	}

	/**
	 * Takes one of the instance's sampled requests for this minute, shared through Redis.
	 *
	 * @returns Whether one was left.
	 */
	private static async _takeSentimentShare(): Promise<boolean> {
		const share = ConfigManager.global.detection.sentiment.requests_per_minute;

		if (share <= 0) return false;

		const key = `repaint:detection:sentiment:${Math.floor(Date.now() / 60_000)}`;

		try {
			const used = await gatewayRedis.incr(key);

			if (used === 1) await gatewayRedis.pexpire(key, 120_000);

			return used <= share;
		} catch (error) {
			this._reportSometimes(
				"sentiment_limit",
				error,
				"Could not count a sampled request."
			);

			return false;
		}
	}

	/**
	 * Gets the limits on scanning again.
	 *
	 * @returns The limits.
	 */
	private static get _limits(): RescanLimits {
		this._rescanLimits ??= new RescanLimits(gatewayRedis, (error, guildId) =>
			this._reportSometimes(
				"rescan_limits",
				error,
				`Could not check the limits on scanning again for ${guildId}.`
			)
		);

		return this._rescanLimits;
	}

	/**
	 * Counts a scan's Jev input tokens against the server's month, and tells the server's alert
	 * channel the first time it reaches 80% and 100% of its budget.
	 *
	 * @param guildId The server.
	 * @param tokens The tokens the scan used.
	 * @param limit The tier's tokens per month.
	 * @returns A promise that resolves once they're counted and any notice is posted.
	 */
	private static async _spendTokens(
		guildId: string,
		tokens: number,
		limit: number
	): Promise<void> {
		const now = new Date();
		const month = utcMonth(now);
		const total = await this._scans.addMonthlyTokens(guildId, month, tokens);
		const share = budgetNotice(total, limit);

		if (share === null || !(await this._scans.claimTokenNotice(guildId, month, share)))
			return;

		const config = await ConfigManager.getGuildConfig(guildId);
		const { webhook } = config.data.detection.alerts;

		if (!webhook) return;

		const variables = {
			detection_budget_used: share,
			detection_budget_resets_timestamp: budgetResetsAt(now)
		};
		const rendered =
			share === 100
				? config.render("detection.budget_used", variables)
				: config.render("detection.budget_low", variables);

		if (rendered.status !== "ready") return;

		await DETECTION_ALERT_WEBHOOKS.post(webhook, {
			...rendered.body,
			allowed_mentions: { parse: [] }
		});
	}

	/**
	 * Lists messages that weren't scanned, counting them on the Live page. Those OpenAI's check or
	 * sampling passed over are scanning at work; any others mean messages are going unchecked.
	 *
	 * @param guildId The server.
	 * @param skips The messages.
	 * @returns A promise that resolves once they're listed.
	 */
	private static _recordSkips(guildId: string, skips: readonly SkippedMessage[]): Promise<void> {
		const unchecked = skips.filter(
			skip =>
				skip.reason !== DetectionGapReason.NotEscalated &&
				skip.reason !== DetectionGapReason.SampledOut
		).length;
		const channels = new Map<string, number>();

		if (unchecked) PeakManager.sight(guildId, { kind: "degraded", value: unchecked });

		for (const skip of skips)
			channels.set(skip.channelId, (channels.get(skip.channelId) ?? 0) + 1);

		for (const [channelId, count] of channels)
			Live.telemetry.count(guildId, "notChecked", count, channelId);

		return DetectionManager.skip(guildId, skips);
	}

	private static _reportSometimes(key: string, error: unknown, message: string): void {
		if (this._isDue(key)) captureError(error, message, { component: "content_analysis" });
	}

	/**
	 * Checks whether a repeating failure is due to be reported again, and marks it reported.
	 *
	 * @param key Which failure it is.
	 * @returns Whether it's due.
	 */
	private static _isDue(key: string): boolean {
		const now = Date.now();

		if (now - (this._reportedAt.get(key) ?? 0) < REPORT_EVERY_MS) return false;

		this._reportedAt.set(key, now);
		return true;
	}
}

/**
 * Checks whether a server's content is scanned: AI Auto Moderation and scanning are on, and a
 * running flow receives what would be found.
 *
 * @param config The server's configuration.
 * @returns Whether it is.
 */
function isScanning(config: GuildConfig): boolean {
	const { detection } = config.data;

	return (
		detection.enabled &&
		detection.content_analysis.enabled &&
		hasRunningContentFlow(detection, config.limit("detection_flows"))
	);
}

/**
 * Answers a server's scan conditions for one message: which custom signals and whether Filter
 * bypass are asked, and whether its media is read. A condition Repaint can't answer leaves its check
 * out, and names it.
 *
 * @param scanning The server's Content Analysis settings.
 * @param signals Its custom signals that are on.
 * @param job The message.
 * @returns What it's checked for.
 */
function askedChecks(
	scanning: GuildConfig["data"]["detection"]["content_analysis"],
	signals: ScanServer["signals"],
	job: ScanJob
): ScanAsks {
	const values = job.conditionValues ?? {};
	const unread: string[] = [];
	const ask = (condition: string, input: string): boolean => {
		const answer = answerScanCondition(condition, values);

		if (answer === "unknown") unread.push(input);

		return answer === "yes";
	};
	const asked = signals.filter(signal => ask(signal.ask_when, `custom_signal:${signal.id}`));
	const isBypassAsked =
		scanning.filter_bypass.enabled &&
		ask(scanning.filter_bypass.ask_when, FILTER_BYPASS_INPUT);
	// The scanner records unread media's own gap.
	const media = answerScanCondition(scanning.media_when, values);

	return { signals: asked, isBypassAsked, media, unread };
}

/**
 * Gets where a message was sent and by whom, which decides what may read it and AutoMod's
 * exemptions.
 *
 * @param message The message.
 * @returns Its channels and its author's roles.
 */
export function messageScope(message: GuildMessage): MessageScope {
	const roleIds = message.member?.roles;

	return {
		...channelChain(message.channelId),
		roleIds: roleIds ?? [],
		// A webhook is no member, so it has no roles to be immune by.
		areRolesUnknown: !roleIds && !message.webhookId
	};
}

/**
 * Gets a channel's ID with those of the channels it's under: a thread's channel, and that
 * channel's category.
 *
 * @param channelId The channel.
 * @returns The IDs, and whether the cache ran out before the top.
 */
function channelChain(channelId: string): Pick<MessageScope, "channelIds" | "isChainBroken"> {
	const channelIds: Snowflake[] = [channelId];
	let channel = client.state.channels.peek(channelId);

	while (channel?.isGuildBased() && channel.parentId !== null && channelIds.length < 3) {
		channelIds.push(channel.parentId);
		channel = client.state.channels.peek(channel.parentId);
	}

	return { channelIds, isChainBroken: !channel && channelIds.length < 3 };
}

/**
 * Reads an action's settings as an object.
 *
 * @param params The stored settings.
 * @returns The settings, or nothing.
 */
function readParams(params: unknown): object {
	return typeof params === "object" && params !== null ? params : {};
}

/**
 * Builds the scan of a message a flow's level asks Jev about.
 *
 * @param guildId The server.
 * @param message The message.
 * @param scope Where it is.
 * @param signalId The custom signal asked.
 * @returns The scan.
 */
function askedJob(
	guildId: string,
	message: AskableMessage,
	scope: MessageScope,
	signalId: string
): ScanJob {
	return {
		guildId,
		target: {
			messageId: message.id,
			channelId: message.channelId,
			authorId: message.authorId,
			observedAt: message.createdAt,
			text: message.text
		},
		message: {
			id: message.id,
			author_id: message.authorId,
			content: message.text,
			attachment_urls: []
		},
		referenceId: message.referenceId,
		media: { media: [], unchecked: 0 },
		scope,
		screening: { withheld: null },
		spent: false,
		risk: ASKED_RISK,
		isRouted: true,
		isRescan: true,
		asked: signalId,
		enqueuedAt: Date.now()
	};
}
