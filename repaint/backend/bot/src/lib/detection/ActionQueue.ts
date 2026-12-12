import { isReversible } from "@repaint/config";
import {
	DetectionAction,
	DetectionActionStatus,
	DetectionActorType,
	DetectionCase,
	DetectionCaseEventType,
	DetectionCaseStatus,
	DetectionUndoStatus
} from "@repaint/database";
import { SYSTEM_ACTOR, writeEvent } from "@lib/detection/Cases.js";
import { GuildTransaction, runForGuild } from "@lib/detection/Transaction.js";
import { DetectionDependencies } from "@lib/detection/Types.js";

/**
 * Why an action that was running when its worker stopped is marked failed.
 */
export const INTERRUPTED_CODE = "interrupted";

/**
 * Why a flow's waiting action was dropped while AI Auto Moderation was off.
 */
const MODULE_OFF_CODE = "module_off";

/**
 * Why an action whose executor threw is marked failed.
 */
const EXECUTOR_ERROR_CODE = "executor_error";

/**
 * How many actions one claim takes.
 */
const CLAIM_SIZE = 20;

/**
 * The most claims one run makes, so a busy server can't hold a worker forever.
 */
const MAX_CLAIMS = 25;

/**
 * Whether an action ran.
 */
export type ActionOutcome =
	| { readonly ok: true; readonly infractionId?: string }
	| {
			readonly ok: false;
			readonly errorCode: string;

			/** Whether it was left undone on purpose, so it's recorded as cancelled. */
			readonly isSkipped?: boolean;
	  };

/**
 * The kinds of action run or undone, for each case.
 */
export type RanActions = Map<string, Set<DetectionAction["type"]>>;

/**
 * Whether an action was undone. `skipped` means nothing needed undoing.
 */
export type UndoOutcome =
	| { readonly status: "undone" | "skipped" }
	| { readonly status: "failed"; readonly errorCode: string };

/**
 * Carries out detection actions. Punishments go through the same path as moderator commands.
 */
export interface DetectionActionExecutor {
	/**
	 * Runs an action. It's only ever asked to once.
	 *
	 * @param action The action.
	 * @param detectionCase Its case.
	 * @returns Whether it worked.
	 */
	execute(action: DetectionAction, detectionCase: DetectionCase): Promise<ActionOutcome>;

	/**
	 * Undoes a completed action after its case was marked as a false positive.
	 *
	 * @remarks A mute or ban must be left in place, and reported as `skipped`, when a moderator
	 * punished the member again afterwards.
	 * @param action The action.
	 * @param detectionCase Its case.
	 * @returns Whether it was undone.
	 */
	undo(action: DetectionAction, detectionCase: DetectionCase): Promise<UndoOutcome>;
}

/**
 * Claims a server's waiting actions and records how they went. An action is claimed once and never
 * retried, so no member is punished twice.
 */
export default class ActionQueue {
	/**
	 * The database and clock.
	 */
	private readonly _dependencies: DetectionDependencies;

	/**
	 * @param dependencies The database and clock.
	 */
	public constructor(dependencies: DetectionDependencies) {
		this._dependencies = dependencies;
	}

	/**
	 * Cancels a server's waiting actions that flows decided by themselves, for while AI Auto
	 * Moderation is off. Ones a moderator confirmed still run.
	 *
	 * @param guildId The server.
	 * @returns The cases affected.
	 */
	public cancelFlowActions(guildId: string): Promise<Set<string>> {
		return runForGuild(this._dependencies, guildId, async transaction => {
			const cancelled = await transaction.trx
				.updateTable("DetectionAction")
				.set({
					status: DetectionActionStatus.Cancelled,
					error_code: MODULE_OFF_CODE,
					completed_at: transaction.now
				})
				.where("guild_id", "=", guildId)
				.where("status", "=", DetectionActionStatus.Pending)
				.where("decided_by_type", "=", DetectionActorType.Flow)
				.returning("case_id")
				.execute();

			return new Set(cancelled.map(action => action.case_id));
		});
	}

	/**
	 * Lists the servers with actions or undos waiting to run, which a restart can leave.
	 *
	 * @returns The servers' IDs.
	 */
	public async guildsWaiting(): Promise<string[]> {
		const rows = await this._dependencies.database
			.selectFrom("DetectionAction")
			.select("guild_id")
			.distinct()
			.where(eb =>
				eb.or([
					eb("status", "=", DetectionActionStatus.Pending),
					eb("undo_status", "=", DetectionUndoStatus.Pending)
				])
			)
			.execute();

		return rows.map(row => row.guild_id);
	}

	/**
	 * Runs a server's waiting actions, then its waiting undos.
	 *
	 * @param guildId The server.
	 * @param executor Carries them out.
	 * @param onError Receives unexpected exceptions, whose actions are marked failed.
	 * @returns The kinds of action run or undone, for each case.
	 */
	public async run(
		guildId: string,
		executor: DetectionActionExecutor,
		onError: (error: unknown, action: DetectionAction) => void
	): Promise<RanActions> {
		const ran: RanActions = new Map();

		for (let claim = 0; claim < MAX_CLAIMS; claim++) {
			const actions = await this.claim(guildId);
			if (!actions.length) break;

			for (const action of actions) noteRun(ran, action);

			for (const action of actions) {
				const outcome = await this._getCase(action)
					.then(detectionCase => executor.execute(action, detectionCase))
					.catch((error: unknown): ActionOutcome => {
						onError(error, action);

						return { ok: false, errorCode: EXECUTOR_ERROR_CODE };
					});

				await this.complete(guildId, action.id, outcome);
			}
		}

		for (let claim = 0; claim < MAX_CLAIMS; claim++) {
			const actions = await this.claimUndos(guildId);
			if (!actions.length) break;

			for (const action of actions) noteRun(ran, action);

			for (const action of actions) {
				const outcome = await this._getCase(action)
					.then(detectionCase => executor.undo(action, detectionCase))
					.catch((error: unknown): UndoOutcome => {
						onError(error, action);

						return { status: "failed", errorCode: EXECUTOR_ERROR_CODE };
					});

				await this.completeUndo(guildId, action.id, outcome);
			}
		}

		return ran;
	}

	/**
	 * Takes some of a server's waiting actions. Two workers never take the same one.
	 *
	 * @param guildId The server.
	 * @returns The actions, in the order to run them.
	 */
	public async claim(guildId: string): Promise<DetectionAction[]> {
		const rows = await this._dependencies.database
			.updateTable("DetectionAction")
			.set({
				status: DetectionActionStatus.Running,
				started_at: this._dependencies.now()
			})
			.where("guild_id", "=", guildId)
			.where("id", "in", eb =>
				eb
					.selectFrom("DetectionAction")
					.select("id")
					.where("guild_id", "=", guildId)
					.where("status", "=", DetectionActionStatus.Pending)
					.orderBy("created_at")
					.orderBy("position")
					.orderBy("id")
					.limit(CLAIM_SIZE)
					.forUpdate()
					.skipLocked()
			)
			.returningAll()
			.execute();

		return rows.sort(compareActions);
	}

	/**
	 * Takes some of a server's waiting undos. Two workers never take the same one.
	 *
	 * @param guildId The server.
	 * @returns The actions to undo, in the order they ran.
	 */
	public async claimUndos(guildId: string): Promise<DetectionAction[]> {
		const rows = await this._dependencies.database
			.updateTable("DetectionAction")
			.set({
				undo_status: DetectionUndoStatus.Running,
				undo_started_at: this._dependencies.now()
			})
			.where("guild_id", "=", guildId)
			.where("id", "in", eb =>
				eb
					.selectFrom("DetectionAction")
					.select("id")
					.where("guild_id", "=", guildId)
					.where("undo_status", "=", DetectionUndoStatus.Pending)
					.orderBy("created_at")
					.orderBy("position")
					.orderBy("id")
					.limit(CLAIM_SIZE)
					.forUpdate()
					.skipLocked()
			)
			.returningAll()
			.execute();

		return rows.sort(compareActions);
	}

	/**
	 * Records how a claimed action went. If its case was dismissed while it ran, an undo is queued.
	 *
	 * @param guildId The server.
	 * @param actionId The action.
	 * @param outcome How it went.
	 * @returns Whether the action was waiting for an outcome.
	 */
	public complete(guildId: string, actionId: string, outcome: ActionOutcome): Promise<boolean> {
		return runForGuild(this._dependencies, guildId, async transaction => {
			const action = await findAction(transaction, actionId);
			const isAwaited =
				action?.status === DetectionActionStatus.Running ||
				// The truth replaces a guess: an action presumed interrupted did finish.
				(action?.status === DetectionActionStatus.Failed &&
					action.error_code === INTERRUPTED_CODE);

			if (!action || !isAwaited) return false;

			const detectionCase = await findCase(transaction, action.case_id);
			const status = outcome.ok
				? DetectionActionStatus.Succeeded
				: outcome.isSkipped
					? DetectionActionStatus.Cancelled
					: DetectionActionStatus.Failed;

			const infractionId = outcome.ok ? (outcome.infractionId ?? null) : null;
			const errorCode = outcome.ok ? null : toErrorCode(outcome.errorCode);
			const needsUndo =
				outcome.ok &&
				detectionCase.status === DetectionCaseStatus.Dismissed &&
				isReversible(action);

			await transaction.trx
				.updateTable("DetectionAction")
				.set({
					status,
					infraction_id: infractionId,
					error_code: errorCode,
					completed_at: transaction.now,
					...(needsUndo
						? {
								undo_status: DetectionUndoStatus.Pending,
								undo_requested_by: detectionCase.closed_by_id
							}
						: {})
				})
				.where("guild_id", "=", guildId)
				.where("id", "=", action.id)
				.execute();

			await writeEvent(
				transaction,
				detectionCase,
				DetectionCaseEventType.ActionCompleted,
				{ type: action.decided_by_type, id: action.decided_by_id },
				{
					action_id: action.id,
					type: action.type,
					status,
					infraction_id: infractionId,
					error_code: errorCode
				}
			);

			return true;
		});
	}

	/**
	 * Records how a claimed undo went.
	 *
	 * @param guildId The server.
	 * @param actionId The action.
	 * @param outcome How it went.
	 * @returns Whether the undo was waiting for an outcome.
	 */
	public completeUndo(
		guildId: string,
		actionId: string,
		outcome: UndoOutcome
	): Promise<boolean> {
		return runForGuild(this._dependencies, guildId, async transaction => {
			const action = await findAction(transaction, actionId);
			const isAwaited =
				action?.undo_status === DetectionUndoStatus.Running ||
				(action?.undo_status === DetectionUndoStatus.Failed &&
					action.error_code === INTERRUPTED_CODE);

			if (!action || !isAwaited) return false;

			const status = {
				undone: DetectionUndoStatus.Succeeded,
				skipped: DetectionUndoStatus.Skipped,
				failed: DetectionUndoStatus.Failed
			}[outcome.status];
			const errorCode =
				outcome.status === "failed" ? toErrorCode(outcome.errorCode) : null;

			await transaction.trx
				.updateTable("DetectionAction")
				.set({
					undo_status: status,
					error_code: errorCode,
					undone_at: outcome.status === "undone" ? transaction.now : null
				})
				.where("guild_id", "=", guildId)
				.where("id", "=", action.id)
				.execute();

			await writeEvent(
				transaction,
				await findCase(transaction, action.case_id),
				DetectionCaseEventType.ActionUndone,
				action.undo_requested_by
					? { type: DetectionActorType.Moderator, id: action.undo_requested_by }
					: SYSTEM_ACTOR,
				{ action_id: action.id, type: action.type, status, error_code: errorCode }
			);

			return true;
		});
	}

	/**
	 * Marks actions and undos that have run for too long, usually because their worker stopped, as
	 * failed. They aren't retried, since they may have already happened.
	 *
	 * @param guildId The server.
	 * @param startedBefore Only work claimed before this time.
	 * @returns How many were marked.
	 */
	public failInterrupted(guildId: string, startedBefore: Date): Promise<number> {
		return runForGuild(this._dependencies, guildId, async transaction => {
			const actions = await transaction.trx
				.updateTable("DetectionAction")
				.set({
					status: DetectionActionStatus.Failed,
					error_code: INTERRUPTED_CODE,
					completed_at: transaction.now
				})
				.where("guild_id", "=", guildId)
				.where("status", "=", DetectionActionStatus.Running)
				.where("started_at", "<", startedBefore)
				.returningAll()
				.execute();
			const undos = await transaction.trx
				.updateTable("DetectionAction")
				.set({ undo_status: DetectionUndoStatus.Failed, error_code: INTERRUPTED_CODE })
				.where("guild_id", "=", guildId)
				.where("undo_status", "=", DetectionUndoStatus.Running)
				.where("undo_started_at", "<", startedBefore)
				.returningAll()
				.execute();

			for (const action of actions)
				await recordInterruption(
					transaction,
					action,
					DetectionCaseEventType.ActionCompleted,
					DetectionActionStatus.Failed
				);

			for (const action of undos)
				await recordInterruption(
					transaction,
					action,
					DetectionCaseEventType.ActionUndone,
					DetectionUndoStatus.Failed
				);

			return actions.length + undos.length;
		});
	}

	/**
	 * Reads an action's case.
	 *
	 * @param action The action.
	 * @returns Its case.
	 */
	private _getCase(action: DetectionAction): Promise<DetectionCase> {
		return this._dependencies.database
			.selectFrom("DetectionCase")
			.selectAll()
			.where("guild_id", "=", action.guild_id)
			.where("id", "=", action.case_id)
			.executeTakeFirstOrThrow();
	}
}

/**
 * Notes that an action of a case ran.
 *
 * @param ran What ran so far.
 * @param action The action.
 */
function noteRun(ran: RanActions, action: DetectionAction): void {
	ran.set(action.case_id, (ran.get(action.case_id) ?? new Set()).add(action.type));
}

/**
 * Orders actions as their flow listed them, oldest decision first.
 *
 * @param first One action.
 * @param second The other.
 * @returns A negative number when the first runs first.
 */
function compareActions(first: DetectionAction, second: DetectionAction): number {
	return (
		first.created_at.getTime() - second.created_at.getTime() ||
		first.position - second.position ||
		first.id.localeCompare(second.id)
	);
}

/**
 * Records in a case's history that one of its actions or undos was interrupted.
 *
 * @param transaction The server's transaction.
 * @param action The action.
 * @param type Whether the action or its undo was interrupted.
 * @param status The status it was marked with.
 * @returns A promise that resolves once the entry is written.
 */
async function recordInterruption(
	transaction: GuildTransaction,
	action: DetectionAction,
	type: DetectionCaseEventType,
	status: string
): Promise<void> {
	await writeEvent(
		transaction,
		await findCase(transaction, action.case_id),
		type,
		SYSTEM_ACTOR,
		{
			action_id: action.id,
			type: action.type,
			status,
			error_code: INTERRUPTED_CODE
		}
	);
}

/**
 * Reads one of the server's actions.
 *
 * @param transaction The server's transaction.
 * @param actionId The action.
 * @returns The action, if the server has it.
 */
function findAction(
	transaction: GuildTransaction,
	actionId: string
): Promise<DetectionAction | undefined> {
	return transaction.trx
		.selectFrom("DetectionAction")
		.selectAll()
		.where("guild_id", "=", transaction.guildId)
		.where("id", "=", actionId)
		.executeTakeFirst();
}

/**
 * Reads one of the server's cases.
 *
 * @param transaction The server's transaction.
 * @param caseId The case.
 * @returns The case.
 */
function findCase(transaction: GuildTransaction, caseId: string): Promise<DetectionCase> {
	return transaction.trx
		.selectFrom("DetectionCase")
		.selectAll()
		.where("guild_id", "=", transaction.guildId)
		.where("id", "=", caseId)
		.executeTakeFirstOrThrow();
}

/**
 * Keeps error codes short and free of raw exception text.
 *
 * @param code The code an executor gave.
 * @returns The code, or "unknown" when it isn't a short identifier.
 */
function toErrorCode(code: string): string {
	return /^[a-z0-9_]{1,64}$/i.test(code) ? code : "unknown";
}
