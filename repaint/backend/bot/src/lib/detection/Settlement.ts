import {
	DB,
	DetectionActionStatus,
	DetectionActionType,
	DetectionSubjectType
} from "@repaint/database";
import { Kysely } from "kysely";

import ActionQueue, { ActionOutcome, DetectionActionExecutor } from "@lib/detection/ActionQueue.js";

/**
 * The most messages looked up at once.
 */
const MESSAGE_BATCH = 100;

/**
 * Action types that don't change what a case's alert shows once it's posted.
 */
const PUBLISHING_ACTIONS: ReadonlySet<string> = new Set([
	DetectionActionType.Notify,
	DetectionActionType.Log,
	DetectionActionType.AskJev
]);

/**
 * The cases something changed.
 */
export interface CaseChanges {
	/** The cases that changed. */
	readonly changed?: Iterable<string>;

	/** The cases that reached a new highest band. */
	readonly banded?: Iterable<string>;

	/** The cases a step just escalated, which are alerted afresh whatever their flow notifies. */
	readonly escalated?: Iterable<string>;
}

/**
 * The alert publisher, as settling uses it.
 */
export interface SettlementPublisher {
	/**
	 * Alerts a case.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @returns How it went.
	 */
	publish(guildId: string, caseId: string): Promise<ActionOutcome>;

	/**
	 * Brings a case's alert up to date.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @returns How it went.
	 */
	update(guildId: string, caseId: string): Promise<ActionOutcome>;

	/**
	 * Brings a server's out-of-date alerts in line.
	 *
	 * @param guildId The server.
	 * @returns A promise that resolves once they're handled.
	 */
	sweep(guildId: string): Promise<void>;
}

/**
 * What settling works with.
 */
export interface SettlementDependencies {
	/** The database. */
	readonly database: Kysely<DB>;

	/** The action queue. */
	readonly actions: ActionQueue;

	/** Carries out actions. */
	readonly executor: DetectionActionExecutor;

	/** Posts and updates alerts. */
	readonly publisher: SettlementPublisher;

	/**
	 * Checks whether a server has AI Auto Moderation on.
	 *
	 * @param guildId The server.
	 * @returns Whether it's on.
	 */
	isEnabled(guildId: string): Promise<boolean>;

	/**
	 * Hears of an unexpected failure.
	 *
	 * @param error What went wrong.
	 * @param guildId The server.
	 */
	onError(error: unknown, guildId: string): void;
}

/**
 * Changes waiting for a server's next run.
 */
interface Waiting {
	/** The cases that changed. */
	readonly changed: Set<string>;

	/** The cases that reached a new highest band. */
	readonly banded: Set<string>;

	/** The cases a step just escalated. */
	readonly escalated: Set<string>;

	/** Resolves once the run that covers them finishes. */
	readonly done: Promise<void>;
}

/**
 * What follows a change to a server's cases: running what's waiting, and bringing their alerts up
 * to date. Each server settles one run at a time. Everything it works with is passed in, so it
 * runs against fakes in tests.
 */
export default class Settlement {
	/**
	 * Each server's run in progress.
	 */
	private readonly _running = new Map<string, Promise<void>>();

	/**
	 * Each server's changes waiting for its next run.
	 */
	private readonly _waiting = new Map<string, Waiting>();

	/**
	 * What settling works with.
	 */
	private readonly _dependencies: SettlementDependencies;

	/**
	 * Whether a maintenance pass is under way.
	 */
	private _isMaintaining = false;

	/**
	 * @param dependencies What settling works with.
	 */
	public constructor(dependencies: SettlementDependencies) {
		this._dependencies = dependencies;
	}

	/**
	 * Runs a server's waiting actions and undos, and brings the alerts of changed cases up to date.
	 * While a run is under way, everything asked for meanwhile shares the next one.
	 *
	 * @param guildId The server.
	 * @param changes What changed.
	 * @returns A promise that resolves once a run that covers these changes has finished.
	 */
	public settle(guildId: string, changes: CaseChanges = {}): Promise<void> {
		const waiting = this._waiting.get(guildId) ?? this._queueRun(guildId);

		for (const caseId of changes.changed ?? []) waiting.changed.add(caseId);
		for (const caseId of changes.banded ?? []) waiting.banded.add(caseId);
		for (const caseId of changes.escalated ?? []) waiting.escalated.add(caseId);

		return waiting.done;
	}

	/**
	 * Brings the alerts of cases up to date after messages they flagged were deleted.
	 *
	 * @param guildId The server.
	 * @param messageIds The deleted messages.
	 * @returns A promise that resolves once their alerts are settled.
	 */
	public async messagesDeleted(guildId: string, messageIds: readonly string[]): Promise<void> {
		const caseIds = new Set<string>();

		for (let start = 0; start < messageIds.length; start += MESSAGE_BATCH) {
			const rows = await this._dependencies.database
				.selectFrom("DetectionSignal as signal")
				.innerJoin("DetectionCaseSignal as link", join =>
					join
						.onRef("link.guild_id", "=", "signal.guild_id")
						.onRef("link.signal_id", "=", "signal.id")
				)
				.innerJoin("DetectionAlert as alert", join =>
					join
						.onRef("alert.guild_id", "=", "link.guild_id")
						.onRef("alert.case_id", "=", "link.case_id")
				)
				.select("alert.case_id")
				.distinct()
				.where("signal.guild_id", "=", guildId)
				.where("signal.subject_type", "=", DetectionSubjectType.Message)
				.where(
					"signal.subject_id",
					"in",
					messageIds.slice(start, start + MESSAGE_BATCH)
				)
				.execute();

			for (const row of rows) caseIds.add(row.case_id);
		}

		if (caseIds.size) await this.settle(guildId, { changed: caseIds });
	}

	/**
	 * Runs what a restart or an earlier failure left waiting, then sweeps alerts. A call made while
	 * one is under way does nothing.
	 *
	 * @param isHere Checks whether this worker serves a server.
	 * @returns A promise that resolves once every server is handled.
	 */
	public async maintain(isHere: (guildId: string) => boolean): Promise<void> {
		if (this._isMaintaining) return;

		this._isMaintaining = true;

		try {
			const waiting = new Set(await this._dependencies.actions.guildsWaiting());
			const alerted = await this._dependencies.database
				.selectFrom("DetectionAlert")
				.select("guild_id")
				.distinct()
				.execute();
			const withAlerts = new Set(alerted.map(row => row.guild_id));

			for (const guildId of new Set([...waiting, ...withAlerts])) {
				if (!isHere(guildId)) continue;

				if (waiting.has(guildId))
					await this._attempt(guildId, () => this.settle(guildId));
				if (withAlerts.has(guildId))
					await this._attempt(guildId, () =>
						this._dependencies.publisher.sweep(guildId)
					);
			}
		} finally {
			this._isMaintaining = false;
		}
	}

	/**
	 * Queues a server's next run, after the one in progress.
	 *
	 * @param guildId The server.
	 * @returns The run's waiting changes.
	 */
	private _queueRun(guildId: string): Waiting {
		const changed = new Set<string>();
		const banded = new Set<string>();
		const escalated = new Set<string>();
		const done = (this._running.get(guildId) ?? Promise.resolve())
			.catch(() => undefined)
			.then(() => {
				this._waiting.delete(guildId);

				return this._run(guildId, { changed, banded, escalated });
			});
		const forget = (): void => {
			if (this._running.get(guildId) === done) this._running.delete(guildId);
		};
		const waiting = { changed, banded, escalated, done };

		this._waiting.set(guildId, waiting);
		this._running.set(guildId, done);
		void done.then(forget, forget);

		return waiting;
	}

	/**
	 * Runs a server's waiting actions, then alerts and updates its changed cases.
	 *
	 * @param guildId The server.
	 * @param cases The cases that changed, those that reached a new highest band, and those a
	 * step escalated.
	 * @returns A promise that resolves once the run is over.
	 */
	private async _run(
		guildId: string,
		cases: {
			readonly changed: ReadonlySet<string>;
			readonly banded: ReadonlySet<string>;
			readonly escalated: ReadonlySet<string>;
		}
	): Promise<void> {
		const { changed, banded, escalated } = cases;
		const { actions, executor, publisher, onError } = this._dependencies;
		const isEnabled = await this._dependencies.isEnabled(guildId);
		// Checked on every run, so nothing a flow left waiting runs while the module is off, not
		// even after a restart.
		const cancelled = isEnabled
			? new Set<string>()
			: await actions.cancelFlowActions(guildId);
		const ran = await actions.run(guildId, executor, error => onError(error, guildId));
		const published = new Set<string>();

		// Escalating alerts a case afresh, whether or not its flow notifies.
		for (const caseId of isEnabled ? escalated : []) {
			published.add(caseId);
			await this._attempt(guildId, () => publisher.publish(guildId, caseId));
		}

		// A new highest band alerts again, even without a new level to notify.
		for (const caseId of isEnabled ? banded : []) {
			if (published.has(caseId) || ran.get(caseId)?.has(DetectionActionType.Notify))
				continue;
			if (!(await this._notifies(guildId, caseId))) continue;

			published.add(caseId);
			await this._attempt(guildId, () => publisher.publish(guildId, caseId));
		}

		for (const caseId of new Set([...changed, ...cancelled, ...ran.keys()])) {
			if (published.has(caseId)) continue;

			const types = ran.get(caseId);

			// An alert posted by this run already shows the case, unless more ran since.
			if (
				types?.has(DetectionActionType.Notify) &&
				[...types].every(type => PUBLISHING_ACTIONS.has(type))
			)
				continue;

			await this._attempt(guildId, () => publisher.update(guildId, caseId));
		}
	}

	/**
	 * Checks whether a case's flow asked for it to be alerted.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @returns Whether it did.
	 */
	private async _notifies(guildId: string, caseId: string): Promise<boolean> {
		const action = await this._dependencies.database
			.selectFrom("DetectionAction")
			.select("id")
			.where("guild_id", "=", guildId)
			.where("case_id", "=", caseId)
			.where("type", "=", DetectionActionType.Notify)
			.where("status", "!=", DetectionActionStatus.Cancelled)
			.executeTakeFirst();

		return action !== undefined;
	}

	/**
	 * Runs one piece of work, so one alert's failure never holds up the rest.
	 *
	 * @param guildId The server.
	 * @param work The work.
	 * @returns A promise that resolves once it's run or its failure reported.
	 */
	private async _attempt(guildId: string, work: () => Promise<unknown>): Promise<void> {
		try {
			await work();
		} catch (error) {
			this._dependencies.onError(error, guildId);
		}
	}
}
