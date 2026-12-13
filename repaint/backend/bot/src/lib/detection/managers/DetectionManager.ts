import { Snowflake } from "@discordjs/core";
import {
	BUILT_IN_CONTENT_KINDS,
	BUILT_IN_REPORT_KINDS,
	BUILT_IN_RISK_KINDS,
	MESSAGE_REPORT_KIND,
	MODERATOR_FLAG_KIND,
	flowListensTo,
	CUSTOM_SIGNAL_KIND_PREFIX,
	ReviewVerdict,
	SignalFacts,
	SignalInput,
	SignalProducer,
	TIERS,
	analyzeFlow,
	createSignalKindRegistry,
	retentionCutoffs,
	serverSignalKinds,
	tierLimit
} from "@repaint/config";
import { DashboardCaseQuery } from "@repaint/dashboard-contracts";
import { DetectionSubjectType, SignalSource, UsageKind } from "@repaint/database";
import { captureError } from "@lib/Utils.js";
import { client, database } from "@root/Runtime.js";
import { SkippedMessage } from "@lib/detection/Skips.js";
import { attributedLabel } from "@lib/plugins/Store.js";
import { lastDeclaredLabel } from "@lib/plugins/Cases.js";
import ActionQueue from "@lib/detection/ActionQueue.js";
import { DetectionMaintenance } from "@lib/detection/Maintenance.js";
import DetectionStore, {
	CaseDetail,
	FlagResult,
	HandMoveResult,
	Observation,
	QueueSummary,
	ReviewResult
} from "@lib/detection/DetectionStore.js";
import { QueuePage, countWaitingRecords, listQueue } from "@lib/Queue.js";
import { listCaseFlows } from "@lib/detection/CaseBrowser.js";
import { Confirmation } from "@lib/detection/Cases.js";
import { categoryOf, gatherSignalFacts } from "@lib/detection/Facts.js";
import { DepartureStore } from "@lib/detection/AltLinks.js";
import { FlowTestResult, testFlows } from "@lib/detection/FlowTest.js";
import ScanStore, { utcDay, utcMonth } from "@lib/detection/ScanStore.js";
import {
	DetectionDependencies,
	DetectionGuildContext,
	SubmissionResult
} from "@lib/detection/Types.js";
import { StorageCleanup, StorageUsage } from "@lib/Storage.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Live } from "@lib/live/Live.js";
import { LookupBudget } from "@lib/plugins/Gate.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { DetectionDelivery, cachedChannel, findMember } from "@lib/detection/managers/Discord.js";

/**
 * How long an action may run before it's presumed lost with its worker, in milliseconds.
 */
const INTERRUPTED_AFTER_MS = 10 * 60_000;

/**
 * The share of the detection quota past which new signals lose their content.
 */
const CONTENT_ROOM_SHARE = 0.9;

/**
 * The bot's entry point to anomaly detection: it gives each server's settings and limits to
 * detection, and keeps every server's detection data within its time and storage limits.
 */
export class DetectionManager {
	/**
	 * What detection works with.
	 */
	private static readonly _dependencies: DetectionDependencies = {
		database,
		kinds: createSignalKindRegistry([
			...BUILT_IN_CONTENT_KINDS,
			...BUILT_IN_REPORT_KINDS,
			...BUILT_IN_RISK_KINDS
		]),
		now: () => new Date(),
		keepsTotals: async guildId =>
			(await ConfigManager.getGuildConfig(guildId)).data.detection.statistics_days > 0,
		noticesDropped: guildId => {
			BotErrorManager.record({
				code: "plugin_webhook_failing",
				guildId,
				operation: "Drop the oldest notices waiting for plugin apps."
			});
		}
	};

	/**
	 * Each server's lookups of members its plugin signals name that Repaint doesn't hold.
	 */
	private static readonly _pluginLookups = new LookupBudget(() => Date.now());

	/**
	 * What's kept of bans and kicks, created when first used.
	 */
	private static _departures: DepartureStore | null = null;

	/**
	 * The UTC day names and daily totals were last swept.
	 */
	private static _sweptDay = "";

	/**
	 * Keeps detection data within its limits.
	 */
	private static readonly _maintenance = new DetectionMaintenance(
		DetectionManager._dependencies
	);

	/**
	 * Stores signals and turns them into cases.
	 */
	private static readonly _store = new DetectionStore(DetectionManager._dependencies);

	/**
	 * Each server's daily scan counts.
	 */
	private static readonly _scanBudgets = new ScanStore(database);

	/**
	 * Actions waiting to run.
	 */
	public static readonly actions = new ActionQueue(DetectionManager._dependencies);

	/**
	 * Carries out actions, posts alerts, and takes reviews from them.
	 */
	public static readonly delivery = new DetectionDelivery({
		detection: DetectionManager._dependencies,
		actions: DetectionManager.actions,
		review: (guildId, data) => DetectionManager.review(guildId, data)
	});

	/**
	 * Guilds already told their detection storage is full, until it has room again.
	 */
	private static readonly _full = new Set<Snowflake>();

	/**
	 * Guilds already told new signals are stored without their content, until there's room again.
	 */
	private static readonly _low = new Set<Snowflake>();

	/**
	 * Stores what a producer observed in a guild, and applies its flows.
	 *
	 * @param guildId The guild. Nothing is read from or written to any other.
	 * @param producer Who observed it.
	 * @param observation The signals, and the checks that couldn't run.
	 * @returns What happened to the signals and cases.
	 */
	public static async submit(
		guildId: Snowflake,
		producer: SignalProducer,
		observation: Observation
	): Promise<SubmissionResult> {
		const config = await ConfigManager.getGuildConfig(guildId);
		const facts = await DetectionManager._facts(config, observation.signals ?? [], producer);
		const result = await DetectionManager._store.submit(
			{ ...DetectionManager._context(config), facts },
			producer,
			observation
		);

		DetectionManager._report(config, producer, observation, result);
		DetectionManager._settle(guildId, result);
		DetectionManager._count(guildId, observation, result);

		if (result.isStorageFull)
			void DetectionManager._checkStorage(config).catch((error: unknown) => {
				captureError(error, "Could not check detection storage.", {
					guild_id: guildId
				});
			});

		return result;
	}

	/**
	 * Applies a moderator's verdict to a case. The caller checks that the member may review cases.
	 *
	 * @param guildId The guild.
	 * @param data The case, the verdict, the moderator, and how confirming is applied where what
	 * they were shown is known.
	 * @returns What happened.
	 */
	public static async review(
		guildId: Snowflake,
		data: {
			readonly caseId: number;
			readonly verdict: ReviewVerdict;
			readonly moderatorId: Snowflake;
			readonly confirmation?: Confirmation;
		}
	): Promise<ReviewResult> {
		const config = await ConfigManager.getGuildConfig(guildId);

		return DetectionManager._store.review(DetectionManager._context(config), data);
	}

	/**
	 * Lists a page of the Queue, with cases, member reports, and ban requests, or of every case,
	 * with what a list shows around it.
	 *
	 * @remarks The caller checks that the member may open the moderation dashboard.
	 * @param config The guild's configuration.
	 * @param query What to list.
	 * @returns The page, the flows its cases came from, how full the case queue is, and how many
	 * reports and ban requests wait.
	 */
	public static async browseCases(
		config: GuildConfig,
		query: DashboardCaseQuery
	): Promise<{
		readonly page: QueuePage;
		readonly flows: { id: string; name: string }[];
		readonly queue: QueueSummary;
		readonly waiting: { readonly reports: number; readonly banRequests: number };
	}> {
		const [page, flows, queue, waiting] = await Promise.all([
			listQueue(database, config.id, query),
			listCaseFlows(database, config.id),
			DetectionManager._store.getQueue(DetectionManager._context(config)),
			countWaitingRecords(database, config.id)
		]);

		return { page, flows, queue, waiting };
	}

	/**
	 * Reads one of a guild's cases without its flagged content, and where its alert is.
	 *
	 * @remarks The caller checks that the member may open the moderation dashboard.
	 * @param guildId The guild.
	 * @param caseId The case.
	 * @returns The case and its alert, or null when the guild has no such case.
	 */
	public static async readCase(
		guildId: Snowflake,
		caseId: number
	): Promise<{
		readonly detail: CaseDetail;
		readonly alert: { readonly channel_id: string; readonly message_id: string } | null;
	} | null> {
		const detail = await DetectionManager._store.getCase(guildId, caseId);

		if (!detail) return null;

		const alert = await database
			.selectFrom("DetectionAlert")
			.select(["channel_id", "message_id"])
			.where("guild_id", "=", guildId)
			.where("case_id", "=", caseId)
			.executeTakeFirst();

		return { detail, alert: alert ?? null };
	}

	/**
	 * Reads one of a guild's cases with its flagged content, for deciding what a viewer may see.
	 *
	 * @remarks The caller decides what of the content the viewer is sent.
	 * @param config The guild's configuration.
	 * @param caseId The case.
	 * @returns The case, and the time before which a closed case's content is past what the guild
	 * keeps, or null when the guild has no such case.
	 */
	public static async readCaseWithContent(
		config: GuildConfig,
		caseId: number
	): Promise<{ readonly detail: CaseDetail; readonly contentCutoff: Date } | null> {
		const detail = await DetectionManager._store.getCase(config.id, caseId, {
			includeContent: true
		});

		if (!detail) return null;

		const now = DetectionManager._dependencies.now();

		return {
			detail,
			contentCutoff: retentionCutoffs(now, config.limit("signal_retention_days")).content
		};
	}

	/**
	 * Gets the name a guild knows a signal kind by.
	 *
	 * @param config The guild's configuration.
	 * @param kind The kind.
	 * @returns Its name, or the kind itself once it's gone.
	 */
	public static kindLabel(config: GuildConfig, kind: string): string {
		const kinds = serverSignalKinds(
			DetectionManager._dependencies.kinds,
			config.data.detection,
			config.limit("custom_signals"),
			config.limit("plugin_apps")
		);

		const definition = kinds.get(kind);

		return definition
			? attributedLabel(
					definition,
					config.data.detection.plugins.apps,
					ConfigManager.global.plugins.apps
				)
			: kind;
	}

	/**
	 * Gets a kind's name, as kindLabel does, falling back on the name a plugin kind was last
	 * declared with once it's turned off or its app is gone.
	 *
	 * @param config The guild's configuration.
	 * @param kind The kind.
	 * @returns Its name.
	 */
	public static async kindName(config: GuildConfig, kind: string): Promise<string> {
		const label = DetectionManager.kindLabel(config, kind);

		if (label !== kind || kind.startsWith("repaint.")) return label;

		return (await lastDeclaredLabel(database, config.id, kind)) ?? kind;
	}

	/**
	 * Updates alerts after messages were deleted, without keeping the caller waiting.
	 *
	 * @param guildId The guild.
	 * @param messageIds The deleted messages.
	 */
	public static messagesDeleted(guildId: Snowflake, messageIds: readonly Snowflake[]): void {
		void DetectionManager.delivery
			.messagesDeleted(guildId, messageIds)
			.catch((error: unknown) => {
				captureError(
					error,
					"Could not update AI Auto Moderation alerts after a deletion.",
					{
						guild_id: guildId
					}
				);
			});
	}

	/**
	 * Records flagged messages deleted in Discord, not through Repaint, on their open cases' alerts.
	 *
	 * @param guildId The guild.
	 * @param channelId The channel the messages were in.
	 * @param messageIds The deleted messages Repaint didn't delete.
	 * @param isBulk Whether Discord reported a bulk deletion.
	 */
	public static messagesDeletedOutside(
		guildId: Snowflake,
		channelId: Snowflake,
		messageIds: readonly Snowflake[],
		isBulk: boolean
	): void {
		void DetectionManager.delivery
			.messagesDeletedOutside(guildId, channelId, messageIds, isBulk, Date.now())
			.catch((error: unknown) => {
				captureError(error, "Could not record who deleted flagged messages.", {
					guild_id: guildId
				});
			});
	}

	/**
	 * Checks the alert channel after Discord says a channel or its webhooks changed.
	 *
	 * @param guildId The guild.
	 * @param channelId The channel.
	 */
	public static channelChanged(guildId: Snowflake, channelId: Snowflake): void {
		void DetectionManager.delivery
			.channelChanged(guildId, channelId)
			.catch((error: unknown) => {
				captureError(error, "Could not check the AI Auto Moderation alert channel.", {
					guild_id: guildId
				});
			});
	}

	/**
	 * Applies time limits in the guilds on this worker, marks lost actions as failed, and runs
	 * due detection cleanup rules.
	 *
	 * @returns A promise that resolves once every due guild is maintained.
	 */
	public static async maintain(): Promise<void> {
		await DetectionManager._sweepDepartures().catch((error: unknown) => {
			captureError(error, "Could not sweep what's kept of bans and kicks.");
		});

		// Yesterday's counts stay a while, for a scan that started just before midnight.
		await DetectionManager._scanBudgets.deleteScanDaysBefore(
			utcDay(new Date(Date.now() - 86_400_000))
		);
		// Only the current month's AI token budget is ever read.
		await DetectionManager._scanBudgets.deleteTokenMonthsBefore(utcMonth(new Date()));

		const interruptedBefore = new Date(Date.now() - INTERRUPTED_AFTER_MS);
		// Cleanup rules start at 50% of a quota at the earliest, so smaller usage never needs a look.
		const smallestQuota = Math.min(
			...TIERS.map(tier => tierLimit("detection_storage_bytes", tier.id))
		);

		const [due, large] = await Promise.all([
			DetectionManager._maintenance.findDueGuilds(interruptedBefore),
			StorageUsage.atLeast(UsageKind.Detection, smallestQuota / 2)
		]);

		const guildIds = new Set([
			...due,
			...large.map(guild => guild.guildId),
			...DetectionManager._full
		]);

		for (const guildId of guildIds) {
			if (!client.state.guilds.get(guildId)) continue;

			try {
				const config = await ConfigManager.getGuildConfig(guildId);

				await DetectionManager._maintenance.run(DetectionManager._context(config));
				await DetectionManager.actions.failInterrupted(guildId, interruptedBefore);
				await DetectionManager._checkStorage(config);
			} catch (error) {
				captureError(error, "Could not maintain a guild's detection data.", {
					guild_id: guildId
				});
			}
		}

		await DetectionManager._sweepDaily().catch((error: unknown) => {
			captureError(error, "Could not sweep what's kept by the day.");
		});

		// Not waited for: it makes requests to Discord, which mustn't hold up the next run.
		void DetectionManager.delivery.settlement
			.maintain(guildId => Boolean(client.state.guilds.get(guildId)))
			.catch((error: unknown) => {
				captureError(error, "Could not run waiting AI Auto Moderation work.");
			});
	}

	/**
	 * Sweeps name history and daily totals, once each UTC day.
	 *
	 * @returns A promise that resolves once swept.
	 */
	private static async _sweepDaily(): Promise<void> {
		const day = utcDay(new Date());

		if (DetectionManager._sweptDay === day) return;

		for (const guildId of await DetectionManager._maintenance.findDailyGuilds()) {
			if (!client.state.guilds.get(guildId)) continue;

			try {
				await DetectionManager._maintenance.expireDaily(
					DetectionManager._context(await ConfigManager.getGuildConfig(guildId))
				);
			} catch (error) {
				captureError(error, "Could not sweep a guild's names and totals.", {
					guild_id: guildId
				});
			}
		}

		DetectionManager._sweptDay = day;
	}

	/**
	 * Counts what a submission adds to the server's Live numbers: its stored signals, and its
	 * checks that couldn't run. A retry of a stored signal, and a refused one, count as none. Only
	 * a server with AI Auto Moderation on stores anything, so nothing else is counted.
	 *
	 * @param guildId The guild.
	 * @param observation What was submitted.
	 * @param result What the submission did.
	 */
	private static _count(
		guildId: Snowflake,
		observation: Observation,
		result: SubmissionResult
	): void {
		const stored = result.signals.filter(
			signal => signal.status === "stored" || signal.status === "stored_without_content"
		).length;

		Live.telemetry.count(guildId, "signals", stored);
		Live.telemetry.count(
			guildId,
			"notChecked",
			(observation.gaps?.length ?? 0) - result.rejectedGaps
		);
	}

	/**
	 * Runs what a submission's cases left waiting and updates their alerts. The producer isn't
	 * kept waiting for Discord.
	 *
	 * @param guildId The guild.
	 * @param result What the submission did.
	 */
	private static _settle(guildId: Snowflake, result: Pick<SubmissionResult, "cases">): void {
		if (!result.cases.length) return;

		void DetectionManager.delivery.settlement
			.settle(guildId, {
				changed: result.cases.flatMap(({ caseId, expiredCaseId }) =>
					expiredCaseId ? [caseId, expiredCaseId] : [caseId]
				),
				banded: result.cases
					.filter(entry => entry.alertsBand !== null)
					.map(entry => entry.caseId),
				escalated: result.cases
					.filter(entry => entry.escalates)
					.map(entry => entry.caseId)
			})
			.catch((error: unknown) => {
				captureError(error, "Could not carry out AI Auto Moderation's actions.", {
					guild_id: guildId
				});
			});
	}

	/**
	 * What detection persistence works with.
	 *
	 * @returns The dependencies.
	 */
	public static get dependencies(): DetectionDependencies {
		return DetectionManager._dependencies;
	}

	/**
	 * What's kept of bans and kicks for Risk Analysis.
	 *
	 * @returns The store.
	 */
	public static get departures(): DepartureStore {
		DetectionManager._departures ??= new DepartureStore(DetectionManager._dependencies);

		return DetectionManager._departures;
	}

	/**
	 * Gets what a server's detection data is changed under: its settings and limits.
	 *
	 * @param config The server's configuration.
	 * @returns The context.
	 */
	public static context(config: GuildConfig): DetectionGuildContext {
		return DetectionManager._context(config);
	}

	/**
	 * Deletes what's kept of bans and kicks past its time, or for checks switched off.
	 *
	 * @returns A promise that resolves once every server is swept.
	 */
	private static async _sweepDepartures(): Promise<void> {
		for (const guildId of await DetectionManager.departures.guilds()) {
			if (!client.state.guilds.get(guildId)) continue;

			const config = await ConfigManager.getGuildConfig(guildId);

			await DetectionManager.departures.sweep(DetectionManager._context(config));
		}
	}

	/**
	 * Narrows a guild's configuration to what detection reads.
	 *
	 * @param config The guild's configuration.
	 * @returns The guild's detection context.
	 */
	private static _context(config: GuildConfig): DetectionGuildContext {
		return {
			guildId: config.id,
			config: config.data.detection,
			limit: key => config.limit(key)
		};
	}

	/**
	 * Sends a member's report as a signal, where the server turned that on and a flow listens. It
	 * holds none of what was reported.
	 *
	 * @param guildId The server.
	 * @param report The report as it was filed.
	 * @returns A promise that resolves once it's submitted, or passed over.
	 */
	public static async reportFiled(
		guildId: Snowflake,
		report: {
			readonly id: number;
			readonly messageId: Snowflake;
			readonly channelId: Snowflake;
			readonly authorId: Snowflake;
		}
	): Promise<void> {
		const config = await ConfigManager.getGuildConfig(guildId);
		const { detection } = config.data;
		const signal = { source: SignalSource.Report, kind: MESSAGE_REPORT_KIND.kind };

		if (
			!detection.enabled ||
			!detection.report_signals ||
			!detection.flows.some(flow => flow.enabled && flowListensTo(flow, signal))
		)
			return;

		await DetectionManager.submit(
			guildId,
			{ source: SignalSource.Report },
			{
				signals: [
					{
						kind: MESSAGE_REPORT_KIND.kind,
						subject: { type: DetectionSubjectType.Message, id: report.messageId },
						memberId: report.authorId,
						channelId: report.channelId,
						confidence: 1,
						evidence: { report_id: report.id },
						idempotencyKey: `report:${report.id}`
					}
				]
			}
		);
	}

	/**
	 * Stops a disregarded report's signal counting, and works its open cases out again.
	 *
	 * @param guildId The server.
	 * @param reportId The report.
	 * @returns A promise that resolves once it's withdrawn.
	 */
	public static async reportDisregarded(guildId: Snowflake, reportId: number): Promise<void> {
		const config = await ConfigManager.getGuildConfig(guildId);
		const changed = await DetectionManager._store.withdraw(
			DetectionManager._context(config),
			{
				producer: "report",
				idempotencyKey: `report:${reportId}`
			}
		);

		if (changed.length)
			await DetectionManager.delivery.settlement.settle(guildId, { changed });
	}

	/**
	 * Opens or joins a case about something a moderator flagged, in the flow they chose. The case
	 * waits for review.
	 *
	 * @remarks The caller checks that the member moderates this guild and may see what they flag.
	 * @param guildId The guild.
	 * @param data The flow, what was flagged, who flagged it, and why.
	 * @returns What happened.
	 */
	public static async flag(
		guildId: Snowflake,
		data: {
			readonly flowId: string;
			readonly moderatorId: Snowflake;
			readonly memberId: Snowflake;
			readonly message: { readonly id: Snowflake; readonly channelId: Snowflake } | null;
			readonly reason: string | null;
		}
	): Promise<FlagResult> {
		const config = await ConfigManager.getGuildConfig(guildId);
		const signal: SignalInput = {
			kind: MODERATOR_FLAG_KIND.kind,
			subject: data.message
				? { type: DetectionSubjectType.Message, id: data.message.id }
				: { type: DetectionSubjectType.Member, id: data.memberId },
			memberId: data.memberId,
			channelId: data.message?.channelId ?? null,
			confidence: 1,
			evidence: {
				moderator_id: data.moderatorId,
				...(data.reason ? { reason: data.reason } : {})
			}
		};
		const facts = await DetectionManager._facts(config, [signal]);
		const result = await DetectionManager._store.flag(
			{ ...DetectionManager._context(config), facts },
			{ flowId: data.flowId, signal }
		);

		if (result.status === "flagged")
			DetectionManager._settle(guildId, { cases: result.cases });

		return result;
	}

	/**
	 * Tests unsaved settings over a server's stored signals, changing nothing.
	 *
	 * @remarks The caller checks that the member may change this guild's settings.
	 * @param config The guild's configuration, whose limits apply.
	 * @param draft The unsaved AI Auto Moderation settings, as JSON.
	 * @returns What the flows would have done.
	 */
	public static testFlows(config: GuildConfig, draft: string): Promise<FlowTestResult> {
		return testFlows(
			database,
			DetectionManager._dependencies.kinds,
			{
				guildId: config.id,
				openCaseLimit: config.limit("open_cases"),
				flowLimit: config.limit("detection_flows"),
				customSignalLimit: config.limit("custom_signals"),
				pluginAppLimit: config.limit("plugin_apps"),
				signalDays: config.limit("signal_retention_days")
			},
			draft,
			new Date()
		);
	}

	/**
	 * Moves an open case to another flow for a moderator, and updates both cases' alerts.
	 *
	 * @remarks The caller checks that the member may review cases in this guild.
	 * @param guildId The guild.
	 * @param data The case, the flow, and the moderator.
	 * @returns What happened.
	 */
	public static async moveCase(
		guildId: Snowflake,
		data: { readonly caseId: number; readonly flowId: string; readonly moderatorId: string }
	): Promise<HandMoveResult> {
		const config = await ConfigManager.getGuildConfig(guildId);
		const result = await DetectionManager._store.moveCase(
			DetectionManager._context(config),
			data
		);

		if (result.status === "moved")
			void DetectionManager.delivery.settlement
				.settle(guildId, {
					changed: result.cases.map(entry => entry.caseId),
					banded: result.cases
						.filter(entry => entry.alertsBand !== null)
						.map(entry => entry.caseId)
				})
				.catch((error: unknown) => {
					captureError(error, "Could not update a moved case's alerts.", {
						guild_id: guildId
					});
				});

		return result;
	}

	/**
	 * Gathers what the server's flows read about the signals' members and channels, before the
	 * server is locked.
	 *
	 * @param config The server's configuration.
	 * @param signals The signals about to be submitted.
	 * @param producer Who sends them. A plugin's have only so many members looked up.
	 * @returns Each signal's facts, in order, or undefined when no flow reads any.
	 */
	private static async _facts(
		config: GuildConfig,
		signals: readonly SignalInput[],
		producer?: SignalProducer
	): Promise<readonly (SignalFacts | undefined)[] | undefined> {
		const reads = new Set(
			config.data.detection.flows
				.filter(flow => flow.enabled)
				.flatMap(flow => [...analyzeFlow(flow).reads])
		);

		if (!signals.length || !reads.size) return undefined;

		try {
			return await gatherSignalFacts(
				{
					database,
					now: () => new Date(),
					member: async (guildId, userId) => {
						// An app names members by the hundred, so Discord is asked about only so
						// many of those Repaint doesn't hold.
						if (
							producer?.source === "Plugin" &&
							!client.state.members.get(`${guildId}:${userId}`) &&
							!DetectionManager._pluginLookups.take(guildId)
						)
							return undefined;

						const member = await findMember(guildId, userId);

						return member
							? {
									joinedAt: member.joinedAt?.getTime() ?? null,
									roleIds: member.roles
								}
							: null;
					},
					categoryOf: channelId => categoryOf(channelId, cachedChannel),
					onError: (error, guildId) =>
						captureError(error, "Could not look up a member for a flow.", {
							guild_id: guildId
						})
				},
				config.id,
				signals,
				reads
			);
		} catch (error) {
			// Without them, conditions can't be read, which holds what they decide.
			captureError(error, "Could not gather what flows read.", { guild_id: config.id });
			return undefined;
		}
	}

	/**
	 * Reports what an admin can fix after a submission: a full case queue, and storage that's
	 * filling up. Signals Repaint itself got wrong are reported to the developers instead, except a
	 * custom signal removed or paused while its scan ran, which is no fault of Repaint's.
	 *
	 * @param config The guild's configuration.
	 * @param producer Who sent the signals.
	 * @param observation What was sent.
	 * @param result What storing it did.
	 */
	private static _report(
		config: GuildConfig,
		producer: SignalProducer,
		observation: Observation,
		result: SubmissionResult
	): void {
		for (const flow of result.fullQueueFlows)
			BotErrorManager.record({
				code: "detection_queue_full",
				guildId: config.id,
				operation: `Open a case for the flow "${flow.name}".`
			});

		for (const flow of result.unroutedFlows)
			BotErrorManager.record({
				code: "detection_route_target",
				guildId: config.id,
				operation: `Route from the flow "${flow.name}".`
			});

		const sent = observation.signals ?? [];

		// A plugin hears about its invalid signals in the API's response instead.
		if (producer.source !== "Plugin")
			for (const [index, signal] of result.signals.entries())
				if (
					signal.status === "rejected" &&
					!sent[index]?.kind.startsWith(CUSTOM_SIGNAL_KIND_PREFIX)
				)
					captureError(new Error(signal.reason), "Rejected a detection signal.", {
						guild_id: config.id
					});

		const isStripped = result.signals.some(
			signal => signal.status === "stored_without_content"
		);

		if (!isStripped || DetectionManager._low.has(config.id)) return;

		DetectionManager._low.add(config.id);
		BotErrorManager.record({
			code: "detection_storage_low",
			guildId: config.id,
			operation: "Keep flagged content with a new signal."
		});
	}

	/**
	 * Lists messages that weren't scanned, and notes them on the open cases they concern.
	 *
	 * @param guildId The server.
	 * @param skips The messages.
	 * @returns A promise that resolves once they're listed.
	 */
	public static async skip(guildId: Snowflake, skips: readonly SkippedMessage[]): Promise<void> {
		const config = await ConfigManager.getGuildConfig(guildId);
		const result = await DetectionManager._store.skip(
			DetectionManager._context(config),
			skips
		);

		if (result.isStorageFull)
			void DetectionManager._checkStorage(config).catch((error: unknown) => {
				captureError(error, "Could not check detection storage.", {
					guild_id: guildId
				});
			});
	}

	/**
	 * Takes messages off the lists of those not scanned, as when they're scanned after all.
	 *
	 * @param guildId The server.
	 * @param messages The messages.
	 * @returns A promise that resolves once they're taken off.
	 */
	public static unskip(
		guildId: Snowflake,
		messages: readonly Omit<SkippedMessage, "reason">[]
	): Promise<void> {
		return DetectionManager._store.unskip(guildId, messages);
	}

	/**
	 * Runs the guild's detection cleanup rule when it's due, and reports a full store once, until
	 * it has room again.
	 *
	 * @param config The guild's configuration.
	 * @returns A promise that resolves once storage is checked.
	 */
	private static async _checkStorage(config: GuildConfig): Promise<void> {
		let usage = await StorageUsage.get(config.id, UsageKind.Detection);
		const plan = StorageCleanup.plan(config, "detection", usage);

		if (plan) {
			const outcome = await DetectionManager._maintenance.cleanup(
				DetectionManager._context(config),
				plan
			);

			StorageCleanup.report(config, "detection", outcome);
			usage = outcome.remainingBytes;
		}

		if (usage < StorageCleanup.quota(config, "detection") * CONTENT_ROOM_SHARE)
			DetectionManager._low.delete(config.id);

		if (!StorageCleanup.isFull(config, "detection", usage)) {
			DetectionManager._full.delete(config.id);
			return;
		}

		if (DetectionManager._full.has(config.id)) return;

		DetectionManager._full.add(config.id);
		StorageCleanup.reportFull(config, "detection");
	}
}
