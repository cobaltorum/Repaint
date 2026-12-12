import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { DetectionActionStatus, DetectionUndoStatus, DetectionAction } from "@repaint/database";

import { DetectionActionExecutor } from "@lib/detection/ActionQueue.js";
import { SubmissionResult } from "@lib/detection/Types.js";
import {
	AUTONOMOUS_FLOW,
	DAY,
	GUILD_A,
	GUILD_B,
	HOOK_TIMEOUT_MS,
	HOUR,
	MODERATOR_ID,
	TEST_DATABASE_URL,
	createHarness,
	memberSignal,
	messageSignal,
	Harness
} from "./Harness.js";

describe.skipIf(!TEST_DATABASE_URL)("detection actions", () => {
	let harness: Harness;

	beforeAll(async () => {
		harness = await createHarness();
	}, HOOK_TIMEOUT_MS);

	beforeEach(() => harness.reset());

	afterAll(() => harness?.close(), HOOK_TIMEOUT_MS);

	/** An executor that succeeds, and remembers what it was asked to do. */
	const fakeExecutor = (overrides: Partial<DetectionActionExecutor> = {}) => {
		const executed: string[] = [];
		const undone: string[] = [];
		const executor: DetectionActionExecutor = {
			execute: async action => {
				executed.push(action.type);

				return action.type === "Infraction"
					? { ok: true, infractionId: "900000000000000001" }
					: { ok: true };
			},
			undo: async action => {
				undone.push(action.type);

				return { status: "undone" };
			},
			...overrides
		};

		return { executor, executed, undone };
	};

	const run = (executor: DetectionActionExecutor, errors: unknown[] = []) =>
		harness.queue.run(GUILD_A, executor, error => errors.push(error));

	/** The IDs a submission stored, in the order its signals were sent. */
	const signalIds = (result: SubmissionResult) =>
		result.signals.map(signal => (signal as { signalId: string }).signalId);

	/** Opens a case that an autonomous flow acts on. */
	const act = async () => {
		const server = harness.server(GUILD_A, { flows: [AUTONOMOUS_FLOW] });
		const result = await harness.submit(server, {
			signals: [messageSignal("300000000000000001")]
		});

		return { server, caseId: result.cases[0]!.caseId };
	};

	const actions = async (caseId: string) =>
		(await harness.store.getCase(GUILD_A, caseId))!.actions;

	const byType = async (caseId: string, type: DetectionAction["type"]) =>
		(await actions(caseId)).find(action => action.type === type)!;

	const dismiss = (server: ReturnType<Harness["server"]>, caseId: string) =>
		harness.store.review(server, { caseId, verdict: "dismiss", moderatorId: MODERATOR_ID });

	test("run once, in the level's order, with their causes recorded", async () => {
		const { caseId } = await act();
		const fake = fakeExecutor();
		await run(fake.executor);
		await run(fake.executor);

		expect(fake.executed).toEqual(["DeleteContent", "Infraction", "Notify", "Log"]);

		const infraction = await byType(caseId, "Infraction");

		expect(infraction).toMatchObject({
			status: DetectionActionStatus.Succeeded,
			infraction_id: "900000000000000001",
			flow_id: "main",
			decided_by_type: "Flow",
			params: { action: "Mute", duration: "1h", reason: null }
		});
		expect(infraction.signal_ids).toHaveLength(1);

		const { events } = (await harness.store.getCase(GUILD_A, caseId))!;

		expect(events.filter(event => event.type === "ActionCompleted")).toHaveLength(4);
	});

	test("record failures without raw exception text", async () => {
		const { caseId } = await act();
		const errors: unknown[] = [];
		const { executor } = fakeExecutor({
			execute: async action => {
				if (action.type === "DeleteContent") throw new Error("token abc123 refused");
				if (action.type === "Infraction")
					return { ok: false, errorCode: "Missing Permissions: <raw>" };

				return { ok: true };
			}
		});
		await run(executor, errors);

		expect(errors).toHaveLength(1);
		expect((await byType(caseId, "DeleteContent")).error_code).toBe("executor_error");
		expect(await byType(caseId, "Infraction")).toMatchObject({
			status: DetectionActionStatus.Failed,
			error_code: "unknown"
		});
		expect(await byType(caseId, "Notify")).toMatchObject({ status: "Succeeded" });
	});

	test("a false positive undoes what can be undone", async () => {
		const { server, caseId } = await act();
		const fake = fakeExecutor();
		await run(fake.executor);
		await dismiss(server, caseId);

		expect((await byType(caseId, "Infraction")).undo_status).toBe(
			DetectionUndoStatus.Pending
		);
		expect((await byType(caseId, "DeleteContent")).undo_status).toBeNull();

		await run(fake.executor);

		expect(fake.undone).toEqual(["Infraction"]);
		expect(await byType(caseId, "Infraction")).toMatchObject({
			undo_status: DetectionUndoStatus.Succeeded,
			undo_requested_by: MODERATOR_ID
		});

		const { events } = (await harness.store.getCase(GUILD_A, caseId))!;

		expect(events.at(-1)).toMatchObject({ type: "ActionUndone", actor_id: MODERATOR_ID });
	});

	test("keeps a punishment the executor reports as superseded", async () => {
		const { server, caseId } = await act();
		const { executor } = fakeExecutor({ undo: async () => ({ status: "skipped" }) });
		await run(executor);
		await dismiss(server, caseId);
		await run(executor);

		expect(await byType(caseId, "Infraction")).toMatchObject({
			undo_status: DetectionUndoStatus.Skipped,
			undone_at: null
		});
	});

	test("undo an action that finished after its case was dismissed", async () => {
		const { server, caseId } = await act();
		const claimed = await harness.queue.claim(GUILD_A);
		await dismiss(server, caseId);
		const infraction = claimed.find(action => action.type === "Infraction")!;
		await harness.queue.complete(GUILD_A, infraction.id, { ok: true });

		expect(await byType(caseId, "Infraction")).toMatchObject({
			status: "Succeeded",
			undo_status: "Pending",
			undo_requested_by: MODERATOR_ID
		});
	});

	test("never retry an interrupted action", async () => {
		const { caseId } = await act();
		const claimed = await harness.queue.claim(GUILD_A);
		harness.advance(HOUR);

		expect(await harness.maintenance.findDueGuilds(harness.now())).toEqual([GUILD_A]);
		expect(await harness.queue.failInterrupted(GUILD_A, harness.now())).toBe(4);
		expect(await harness.queue.claim(GUILD_A)).toHaveLength(0);
		expect(await byType(caseId, "Infraction")).toMatchObject({
			status: "Failed",
			error_code: "interrupted"
		});

		// If it turns out to have run after all, the record says so.
		const infraction = claimed.find(action => action.type === "Infraction")!;

		expect(await harness.queue.complete(GUILD_A, infraction.id, { ok: true })).toBe(true);
		expect(await byType(caseId, "Infraction")).toMatchObject({
			status: "Succeeded",
			error_code: null
		});
	});

	test("acting automatically, name only the signals that may justify it", async () => {
		const server = harness.server(GUILD_A, { flows: [AUTONOMOUS_FLOW] });
		const result = await harness.submit(server, {
			signals: [
				messageSignal("300000000000000001"),
				messageSignal("300000000000000002", {
					kind: "test.content.weak",
					confidence: 0.4
				}),
				messageSignal("300000000000000003", {
					kind: "test.content.other",
					fallback: true
				})
			]
		});
		const ids = signalIds(result);
		const caseId = result.cases[0]!.caseId;

		expect((await byType(caseId, "DeleteContent")).signal_ids).toEqual([ids[0]!]);
		expect((await byType(caseId, "Infraction")).signal_ids).toEqual([ids[0]!]);
		// Alerts and logs still cover everything the case counted.
		expect((await byType(caseId, "Notify")).signal_ids.toSorted()).toEqual(ids);
	});

	test("approved by new signals, name only the signals that may justify them", async () => {
		const server = harness.server(GUILD_A, { flows: [AUTONOMOUS_FLOW] });
		const held = await harness.submit(server, {
			signals: [messageSignal("300000000000000001", { confidence: 0.4 })]
		});
		const caseId = held.cases[0]!.caseId;

		expect((await byType(caseId, "DeleteContent")).status).toBe("Proposed");

		const confident = await harness.submit(server, {
			signals: [messageSignal("300000000000000002")]
		});
		const action = await byType(caseId, "DeleteContent");

		expect(action.status).toBe("Pending");
		expect(action.signal_ids).toEqual(signalIds(confident));
	});

	test("confirmed, cover every signal the case counted, expired ones included", async () => {
		const server = harness.server(GUILD_A);
		const first = await harness.submit(server, {
			signals: [messageSignal("300000000000000001")]
		});
		const caseId = first.cases[0]!.caseId;
		const later = await harness.submit(server, {
			signals: [
				messageSignal("300000000000000002", { kind: "test.content.weak" }),
				// Below its kind's confidence cutoff, so it is attached but never counts.
				messageSignal("300000000000000003", {
					kind: "test.content.other",
					confidence: 0.1
				})
			]
		});
		harness.advance(DAY + HOUR);
		await harness.store.review(server, {
			caseId,
			verdict: "confirm",
			moderatorId: MODERATOR_ID
		});

		expect((await byType(caseId, "DeleteContent")).signal_ids.toSorted()).toEqual([
			signalIds(first)[0]!,
			signalIds(later)[0]!
		]);
	});

	test("are never claimed by two workers", async () => {
		const server = harness.server(GUILD_A, { flows: [AUTONOMOUS_FLOW] });

		for (let index = 0; index < 8; index++)
			await harness.submit(server, {
				signals: [
					memberSignal({
						subject: {
							type: "Member",
							id: String(200_000_000_000_000_100n + BigInt(index))
						}
					})
				]
			});

		const claims = await Promise.all([
			harness.queue.claim(GUILD_A),
			harness.queue.claim(GUILD_A),
			harness.queue.claim(GUILD_A)
		]);
		const ids = claims.flat().map(action => action.id);

		expect(new Set(ids).size).toBe(ids.length);
		expect(ids.length).toBeGreaterThan(0);
	});

	test("can't be claimed or completed from another server", async () => {
		const { caseId } = await act();

		expect(await harness.queue.claim(GUILD_B)).toHaveLength(0);

		const [claimed] = await harness.queue.claim(GUILD_A);

		expect(await harness.queue.complete(GUILD_B, claimed!.id, { ok: true })).toBe(false);
		expect((await actions(caseId)).some(action => action.status === "Succeeded")).toBe(false);
	});
});
