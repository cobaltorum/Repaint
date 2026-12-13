import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
	DetectionActionStatus,
	DetectionCaseEventType,
	DetectionCaseStatus,
	DetectionCloseReason,
	DetectionGapReason,
	DetectionSubjectType,
	SignalSource
} from "@repaint/database";

import { SubmissionResult } from "@lib/detection/Types.js";
import {
	ALL_ACTIONS,
	AUTONOMOUS_FLOW,
	CHANNEL_ID,
	DAY,
	GUILD_A,
	GUILD_B,
	HOOK_TIMEOUT_MS,
	HOUR,
	MEMBER_ID,
	MODERATOR_ID,
	OTHER_MEMBER_ID,
	REVIEWED_FLOW,
	TEST_DATABASE_URL,
	createHarness,
	memberSignal,
	messageSignal,
	testFlow,
	Harness
} from "./Harness.js";

describe.skipIf(!TEST_DATABASE_URL)("detection cases", () => {
	let harness: Harness;

	beforeAll(async () => {
		harness = await createHarness();
	}, HOOK_TIMEOUT_MS);

	beforeEach(() => harness.reset());

	afterAll(() => harness?.close(), HOOK_TIMEOUT_MS);

	/** The one case an observation changed. */
	const onlyCase = (result: SubmissionResult) => {
		expect(result.cases).toHaveLength(1);

		return result.cases[0]!;
	};

	const detail = async (guildId: string, caseId: number) =>
		(await harness.store.getCase(guildId, caseId))!;

	const actionStatuses = async (guildId: string, caseId: number) =>
		Object.fromEntries(
			(await detail(guildId, caseId)).actions.map(action => [action.type, action.status])
		);

	const countCases = async (guildId: string, status?: DetectionCaseStatus) => {
		let query = harness.database
			.selectFrom("DetectionCase")
			.select(eb => eb.fn.countAll<string>().as("count"))
			.where("guild_id", "=", guildId);

		if (status) query = query.where("status", "=", status);

		return Number((await query.executeTakeFirstOrThrow()).count);
	};

	describe("lifecycle", () => {
		test("one weak signal records but opens nothing", async () => {
			const server = harness.server(GUILD_A);
			const result = await harness.submit(server, {
				signals: [memberSignal({ kind: "test.content.weak" })]
			});

			expect(result.signals[0]?.status).toBe("stored");
			expect(result.cases).toHaveLength(0);
			expect(await countCases(GUILD_A)).toBe(0);
		});

		test("earlier weak signals count once the opening rule is met", async () => {
			const server = harness.server(GUILD_A);
			await harness.submit(server, {
				signals: [memberSignal({ kind: "test.content.weak" })]
			});
			await harness.submit(server, {
				signals: [memberSignal({ kind: "test.content.weak" })]
			});
			const opened = onlyCase(
				await harness.submit(server, {
					signals: [memberSignal({ kind: "test.content.other" })]
				})
			);

			expect(opened).toMatchObject({ isNew: true, score: 120, alertsBand: 1 });
			expect((await detail(GUILD_A, opened.caseId)).signals).toHaveLength(3);
		});

		test("new signals attach to the open case and alert only for new bands", async () => {
			const server = harness.server(GUILD_A);
			const opened = onlyCase(await harness.submit(server, { signals: [memberSignal()] }));
			const quiet = onlyCase(
				await harness.submit(server, {
					signals: [memberSignal({ kind: "test.content.weak" })]
				})
			);
			const louder = onlyCase(await harness.submit(server, { signals: [memberSignal()] }));

			expect(quiet).toMatchObject({
				caseId: opened.caseId,
				isNew: false,
				score: 140,
				alertsBand: null
			});
			expect(louder).toMatchObject({ caseId: opened.caseId, score: 240, alertsBand: 3 });
			expect(await countCases(GUILD_A)).toBe(1);
		});

		test("keeps a history of every signal, score, and action", async () => {
			const server = harness.server(GUILD_A);
			const opened = onlyCase(await harness.submit(server, { signals: [memberSignal()] }));
			await harness.submit(server, { signals: [memberSignal()] });
			const { events } = await detail(GUILD_A, opened.caseId);

			expect(events.map(event => event.type)).toEqual([
				DetectionCaseEventType.Opened,
				DetectionCaseEventType.SignalAttached,
				DetectionCaseEventType.BandRaised,
				DetectionCaseEventType.ActionsDecided,
				DetectionCaseEventType.SignalAttached,
				DetectionCaseEventType.BandRaised
			]);
			expect(events.map(event => event.score)).toEqual([100, 100, 100, 100, 200, 200]);
			expect(events.every(event => event.actor_type === "Flow")).toBe(true);
		});

		test("expired signals stop counting, and the case stays open", async () => {
			const server = harness.server(GUILD_A);
			const opened = onlyCase(
				await harness.submit(server, {
					signals: [
						memberSignal({ expiresAt: new Date(harness.now().getTime() + HOUR) }),
						memberSignal({ kind: "test.content.weak" })
					]
				})
			);
			harness.advance(2 * HOUR);

			expect((await harness.maintenance.run(server)).refreshedCases).toBe(1);

			const after = await detail(GUILD_A, opened.caseId);

			expect(after.case).toMatchObject({
				status: DetectionCaseStatus.Open,
				score: 40,
				peak_score: 140,
				band: 0
			});
			expect(after.events.at(-1)?.type).toBe(DetectionCaseEventType.SignalsExpired);
		});

		test("expires a case past the tier's case age", async () => {
			const server = harness.server(GUILD_A);
			const opened = onlyCase(await harness.submit(server, { signals: [memberSignal()] }));
			harness.advance(14 * DAY);

			expect((await harness.maintenance.run(server)).expiredCases).toBe(1);

			const after = await detail(GUILD_A, opened.caseId);

			expect(after.case).toMatchObject({
				status: DetectionCaseStatus.Expired,
				close_reason: DetectionCloseReason.AgeLimit,
				closed_by_type: "System"
			});
			expect(after.actions.map(action => [action.type, action.status])).toEqual([
				["DeleteContent", "Cancelled"],
				["Infraction", "Cancelled"],
				["Notify", "Pending"],
				["Log", "Pending"]
			]);
		});

		test("a used signal never counts toward the flow's next case", async () => {
			const server = harness.server(GUILD_A);
			const first = onlyCase(await harness.submit(server, { signals: [memberSignal()] }));
			await harness.store.review(server, {
				caseId: first.caseId,
				verdict: "dismiss",
				moderatorId: MODERATOR_ID
			});
			const small = await harness.submit(server, {
				signals: [memberSignal({ kind: "test.content.weak" })]
			});

			expect(small.cases).toHaveLength(0);

			const second = onlyCase(await harness.submit(server, { signals: [memberSignal()] }));

			expect(second.caseId).not.toBe(first.caseId);
			expect(second.score).toBe(140);
		});

		test("a retried signal never counts twice", async () => {
			const server = harness.server(GUILD_A);
			const observation = { signals: [memberSignal({ idempotencyKey: "retry-1" })] };
			const first = await harness.submit(server, observation);
			const second = await harness.submit(server, observation);

			expect(second.signals[0]).toEqual({
				status: "duplicate",
				signalId: (first.signals[0] as { signalId: number }).signalId
			});
			expect(second.cases).toHaveLength(0);
			expect((await detail(GUILD_A, first.cases[0]!.caseId)).case.score).toBe(100);
		});

		test("rejects unknown signals without storing them", async () => {
			const result = await harness.submit(harness.server(GUILD_A), {
				signals: [memberSignal({ kind: "test.content.unknown" })]
			});

			expect(result.signals[0]?.status).toBe("rejected");
			expect(
				await harness.database.selectFrom("DetectionSignal").selectAll().execute()
			).toHaveLength(0);
		});

		test("stores a disabled kind without giving it to flows", async () => {
			const server = harness.server(GUILD_A, {
				signals: { "test.content.strong": { enabled: false } }
			});
			const result = await harness.submit(server, { signals: [memberSignal()] });

			expect(result.signals[0]?.status).toBe("stored");
			expect(result.cases).toHaveLength(0);
		});

		test("gathers a member's messages in one case, or one case per message", async () => {
			const server = harness.server(GUILD_A, {
				flows: [REVIEWED_FLOW, testFlow({ id: "per-message", case_subject: "signal" })]
			});
			await harness.submit(server, { signals: [messageSignal("300000000000000001")] });
			await harness.submit(server, { signals: [messageSignal("300000000000000002")] });
			const cases = await harness.database
				.selectFrom("DetectionCase")
				.selectAll()
				.execute();

			expect(cases.filter(row => row.flow_id === "main")).toMatchObject([
				{ subject_type: DetectionSubjectType.Member, subject_id: MEMBER_ID, score: 200 }
			]);
			expect(cases.filter(row => row.flow_id === "per-message")).toHaveLength(2);
		});

		test("keeps channel signals about the channel", async () => {
			const opened = onlyCase(
				await harness.submit(harness.server(GUILD_A), {
					signals: [
						memberSignal({
							subject: { type: DetectionSubjectType.Channel, id: CHANNEL_ID }
						})
					]
				})
			);

			expect((await detail(GUILD_A, opened.caseId)).case).toMatchObject({
				subject_type: DetectionSubjectType.Channel,
				subject_id: CHANNEL_ID,
				member_id: null
			});
		});

		test("only the flows listening to a signal open cases for it", async () => {
			const server = harness.server(GUILD_A, {
				flows: [testFlow({ id: "risk", listens: { sources: [SignalSource.Risk] } })]
			});

			expect(
				(await harness.submit(server, { signals: [memberSignal()] })).cases
			).toHaveLength(0);
		});

		test("pauses flows past the tier's flow limit", async () => {
			const server = harness.server(GUILD_A, {
				flows: [testFlow({ id: "first" }), testFlow({ id: "second" })],
				limits: { detection_flows: 1 }
			});
			const result = await harness.submit(server, { signals: [memberSignal()] });

			expect(result.cases.map(row => row.flowId)).toEqual(["first"]);
		});
	});

	describe("review policies", () => {
		test("fully autonomous: acts and closes, and nothing waits", async () => {
			const server = harness.server(GUILD_A, { flows: [AUTONOMOUS_FLOW] });
			const result = onlyCase(await harness.submit(server, { signals: [memberSignal()] }));

			expect(result.status).toBe(DetectionCaseStatus.AutoResolved);
			expect(await countCases(GUILD_A, DetectionCaseStatus.Open)).toBe(0);
			expect(await actionStatuses(GUILD_A, result.caseId)).toEqual({
				DeleteContent: DetectionActionStatus.Pending,
				Infraction: DetectionActionStatus.Pending,
				Notify: DetectionActionStatus.Pending,
				Log: DetectionActionStatus.Pending
			});
			expect((await detail(GUILD_A, result.caseId)).case).toMatchObject({
				close_reason: DetectionCloseReason.FlowPolicy,
				closed_by_type: "Flow",
				closed_by_id: "main"
			});
		});

		test("fully reviewed: waits, and confirming runs the proposals", async () => {
			const server = harness.server(GUILD_A, { flows: [REVIEWED_FLOW] });
			const result = onlyCase(await harness.submit(server, { signals: [memberSignal()] }));

			expect(result.status).toBe(DetectionCaseStatus.Open);
			expect(await actionStatuses(GUILD_A, result.caseId)).toEqual({
				DeleteContent: DetectionActionStatus.Proposed,
				Infraction: DetectionActionStatus.Proposed,
				Notify: DetectionActionStatus.Pending,
				Log: DetectionActionStatus.Pending
			});

			const review = await harness.store.review(server, {
				caseId: result.caseId,
				verdict: "confirm",
				moderatorId: MODERATOR_ID
			});

			expect(review).toMatchObject({
				status: "reviewed",
				case: {
					status: DetectionCaseStatus.Confirmed,
					closed_by_type: "Moderator",
					closed_by_id: MODERATOR_ID
				}
			});

			const { actions } = await detail(GUILD_A, result.caseId);

			expect(actions.every(action => action.status === "Pending")).toBe(true);
			expect(actions[0]).toMatchObject({
				decided_by_type: "Moderator",
				decided_by_id: MODERATOR_ID
			});
		});

		test("fully reviewed: dismissing drops everything that hasn't run", async () => {
			const server = harness.server(GUILD_A, { flows: [REVIEWED_FLOW] });
			const { caseId } = onlyCase(
				await harness.submit(server, { signals: [memberSignal()] })
			);
			await harness.store.review(server, {
				caseId,
				verdict: "dismiss",
				moderatorId: MODERATOR_ID
			});
			const after = await detail(GUILD_A, caseId);

			expect(after.case.status).toBe(DetectionCaseStatus.Dismissed);
			expect(after.actions.every(action => action.status === "Cancelled")).toBe(true);
		});

		test("mixed: waits at the low level, then acts at the high one", async () => {
			const server = harness.server(GUILD_A, {
				flows: [
					testFlow({
						levels: [
							{
								min_score: 100,
								review: "manual",
								steps: [{ type: "Notify" }]
							},
							{ min_score: 200, review: "automatic", steps: ALL_ACTIONS }
						]
					})
				]
			});
			const low = onlyCase(await harness.submit(server, { signals: [memberSignal()] }));
			const high = onlyCase(await harness.submit(server, { signals: [memberSignal()] }));

			expect(low.status).toBe(DetectionCaseStatus.Open);
			expect(high).toMatchObject({
				caseId: low.caseId,
				status: DetectionCaseStatus.AutoResolved
			});
			expect((await detail(GUILD_A, low.caseId)).actions).toHaveLength(5);
		});

		test("holds an automatic level until confident signals qualify", async () => {
			const server = harness.server(GUILD_A, { flows: [AUTONOMOUS_FLOW] });
			const held = onlyCase(
				await harness.submit(server, { signals: [memberSignal({ confidence: 0.4 })] })
			);

			expect(held.status).toBe(DetectionCaseStatus.Open);
			expect((await actionStatuses(GUILD_A, held.caseId)).Infraction).toBe(
				DetectionActionStatus.Proposed
			);

			const acted = onlyCase(await harness.submit(server, { signals: [memberSignal()] }));

			expect(acted).toMatchObject({
				caseId: held.caseId,
				status: DetectionCaseStatus.AutoResolved
			});
			expect((await actionStatuses(GUILD_A, held.caseId)).Infraction).toBe(
				DetectionActionStatus.Pending
			);
		});

		test("accepts a verdict once, and again only after an automatic close", async () => {
			const server = harness.server(GUILD_A, { flows: [AUTONOMOUS_FLOW] });
			const { caseId } = onlyCase(
				await harness.submit(server, { signals: [memberSignal()] })
			);
			const verdict = () =>
				harness.store.review(server, {
					caseId,
					verdict: "dismiss",
					moderatorId: MODERATOR_ID
				});

			expect((await verdict()).status).toBe("reviewed");
			expect((await verdict()).status).toBe("already_closed");
		});
	});

	describe("limits", () => {
		const subjects = [MEMBER_ID, OTHER_MEMBER_ID, "200000000000000003"];
		const about = (id: string) =>
			memberSignal({ subject: { type: DetectionSubjectType.Member, id } });
		const full = (overflow: string, levels = REVIEWED_FLOW.levels) =>
			harness.server(GUILD_A, {
				flows: [testFlow({ overflow, levels })],
				limits: { open_cases: 2 }
			});

		/** Opens two cases, a minute apart, so the queue is full. */
		const fill = async (server: ReturnType<typeof full>) => {
			const ids: number[] = [];

			for (const id of subjects.slice(0, 2)) {
				ids.push(
					onlyCase(await harness.submit(server, { signals: [about(id)] })).caseId
				);
				harness.advance(60_000);
			}

			return ids;
		};

		test("refuse: opens nothing, and keeps the signal for later", async () => {
			const server = full("refuse");
			const [first] = await fill(server);
			const refused = await harness.submit(server, { signals: [about(subjects[2]!)] });

			expect(refused.signals[0]?.status).toBe("stored");
			expect(refused.cases).toHaveLength(0);
			expect(refused.fullQueueFlows.map(flow => flow.id)).toEqual(["main"]);
			expect(await countCases(GUILD_A, DetectionCaseStatus.Open)).toBe(2);
			expect(await harness.store.getQueue(server)).toEqual({
				openCount: 2,
				limit: 2,
				isFull: true
			});

			await harness.store.review(server, {
				caseId: first!,
				verdict: "confirm",
				moderatorId: MODERATOR_ID
			});
			const later = onlyCase(
				await harness.submit(server, {
					signals: [{ ...about(subjects[2]!), kind: "test.content.weak" }]
				})
			);

			expect(later).toMatchObject({ isNew: true, score: 140 });
		});

		test("refuse: still attaches signals to cases that are open", async () => {
			const server = full("refuse");
			const [first] = await fill(server);
			const result = onlyCase(
				await harness.submit(server, { signals: [about(MEMBER_ID)] })
			);

			expect(result).toMatchObject({ caseId: first, score: 200, isQueueFull: false });
		});

		test("expire oldest: makes room by expiring the flow's oldest case", async () => {
			const server = full("expire_oldest");
			const [first] = await fill(server);
			const result = onlyCase(
				await harness.submit(server, { signals: [about(subjects[2]!)] })
			);

			expect(result).toMatchObject({
				isNew: true,
				expiredCaseId: first,
				isQueueFull: true
			});
			expect((await detail(GUILD_A, first!)).case).toMatchObject({
				status: DetectionCaseStatus.Expired,
				close_reason: DetectionCloseReason.OverflowExpired,
				closed_by_type: "Flow"
			});
			expect(await countCases(GUILD_A, DetectionCaseStatus.Open)).toBe(2);
		});

		test("close automatically: new cases act without taking a place", async () => {
			const server = full("close_automatically");
			await fill(server);
			const result = onlyCase(
				await harness.submit(server, { signals: [about(subjects[2]!)] })
			);

			expect(result.status).toBe(DetectionCaseStatus.AutoResolved);
			expect((await detail(GUILD_A, result.caseId)).case.close_reason).toBe(
				DetectionCloseReason.OverflowClosed
			);
			expect((await actionStatuses(GUILD_A, result.caseId)).Infraction).toBe(
				DetectionActionStatus.Pending
			);
			expect(await countCases(GUILD_A, DetectionCaseStatus.Open)).toBe(2);
		});

		test("autonomous cases keep acting while the queue is full", async () => {
			const waiting = full("refuse");
			await fill(waiting);
			const autonomous = harness.server(GUILD_A, {
				flows: [{ ...AUTONOMOUS_FLOW, id: "auto" }],
				limits: { open_cases: 2 }
			});
			const result = onlyCase(
				await harness.submit(autonomous, { signals: [about(subjects[2]!)] })
			);

			expect(result).toMatchObject({
				status: DetectionCaseStatus.AutoResolved,
				isQueueFull: false
			});
		});

		test("two workers can't open a second case for one subject", async () => {
			const server = harness.server(GUILD_A);
			const other = harness.otherWorker();
			const results = await Promise.all(
				Array.from({ length: 8 }, (_, index) =>
					harness.submit(
						server,
						{ signals: [memberSignal()] },
						index % 2 ? other : harness.store
					)
				)
			);

			expect(
				results.flatMap(result => result.cases).filter(row => row.isNew)
			).toHaveLength(1);
			expect(await countCases(GUILD_A)).toBe(1);
			expect(
				(await harness.database.selectFrom("DetectionCase").selectAll().execute())[0]
					?.score
			).toBe(800);
		});

		test("two workers can't both pass the open case limit", async () => {
			const server = harness.server(GUILD_A, { limits: { open_cases: 3 } });
			const other = harness.otherWorker();
			const results = await Promise.all(
				Array.from({ length: 10 }, (_, index) =>
					harness.submit(
						server,
						{
							signals: [
								about(String(200_000_000_000_000_100n + BigInt(index)))
							]
						},
						index % 2 ? other : harness.store
					)
				)
			);

			expect(results.flatMap(result => result.cases)).toHaveLength(3);
			expect(results.filter(result => result.refusedFlows.length)).toHaveLength(7);
			expect(await countCases(GUILD_A)).toBe(3);
		});

		test("an overdue case gives up its place before maintenance runs", async () => {
			const server = harness.server(GUILD_A, { limits: { open_cases: 1 } });
			await harness.submit(server, { signals: [about(MEMBER_ID)] });
			harness.advance(15 * DAY);
			const result = onlyCase(
				await harness.submit(server, { signals: [about(OTHER_MEMBER_ID)] })
			);

			expect(result.isNew).toBe(true);
			expect(await countCases(GUILD_A, DetectionCaseStatus.Expired)).toBe(1);
		});
	});

	describe("coverage", () => {
		const gap = {
			subject: { type: DetectionSubjectType.Member, id: MEMBER_ID },
			input: "profile_banner",
			reason: DetectionGapReason.Timeout
		};

		test("a case shows what was not checked, from signals and failed checks", async () => {
			const server = harness.server(GUILD_A);
			await harness.submit(server, { gaps: [gap] });
			const { caseId } = onlyCase(
				await harness.submit(server, {
					signals: [
						memberSignal({
							gaps: [
								{
									input: "message_media",
									reason: DetectionGapReason.Unavailable
								}
							]
						})
					]
				})
			);

			expect((await detail(GUILD_A, caseId)).coverage).toEqual({
				type: "partial",
				gaps: [
					{ input: "profile_banner", reason: "Timeout" },
					{ input: "message_media", reason: "Unavailable" }
				]
			});
		});

		test("a later gap joins the open case without changing its score", async () => {
			const server = harness.server(GUILD_A);
			const { caseId } = onlyCase(
				await harness.submit(server, { signals: [memberSignal()] })
			);

			expect((await detail(GUILD_A, caseId)).coverage.type).toBe("complete");

			const result = await harness.submit(server, { gaps: [gap] });
			const after = await detail(GUILD_A, caseId);

			expect(result.cases).toHaveLength(0);
			expect(after.coverage.type).toBe("partial");
			expect(after.case.score).toBe(100);
		});

		test("a failed check never opens or closes a case", async () => {
			await harness.submit(harness.server(GUILD_A, { flows: [AUTONOMOUS_FLOW] }), {
				gaps: [gap, gap, gap]
			});

			expect(await countCases(GUILD_A)).toBe(0);
		});

		test("a case keeps its gaps after they pass retention", async () => {
			const server = harness.server(GUILD_A);
			await harness.submit(server, { gaps: [gap] });
			const { caseId } = onlyCase(
				await harness.submit(server, { signals: [memberSignal()] })
			);
			harness.advance(15 * DAY);
			await harness.maintenance.run(server);

			expect(
				await harness.database.selectFrom("DetectionGap").selectAll().execute()
			).toHaveLength(0);
			expect((await detail(GUILD_A, caseId)).coverage.type).toBe("partial");
		});
	});

	describe("flagged content", () => {
		test("is only returned when asked for, and never enters history", async () => {
			const server = harness.server(GUILD_A);
			const { caseId } = onlyCase(
				await harness.submit(server, {
					signals: [messageSignal("300000000000000001")]
				})
			);
			const gated = await detail(GUILD_A, caseId);
			const revealed = (await harness.store.getCase(GUILD_A, caseId, {
				includeContent: true
			}))!;

			expect(gated.signals[0]).toMatchObject({ content: null, hasContent: true });
			expect(revealed.signals[0]?.content).toEqual({ text: "flagged message text" });
			expect(JSON.stringify([gated.events, gated.actions])).not.toContain(
				"flagged message"
			);
		});
	});

	describe("tenant isolation", () => {
		test("one server's signals never reach another's cases or limits", async () => {
			const a = harness.server(GUILD_A, { limits: { open_cases: 1 } });
			const b = harness.server(GUILD_B, { limits: { open_cases: 1 } });

			// The same member has one weak signal in A and one in B: neither server may add them.
			await harness.submit(a, { signals: [memberSignal({ kind: "test.content.weak" })] });
			await harness.submit(a, { signals: [memberSignal({ kind: "test.content.weak" })] });
			const inB = await harness.submit(b, {
				signals: [memberSignal({ kind: "test.content.other" })]
			});

			expect(inB.cases).toHaveLength(0);

			// A's full queue does not fill B's.
			await harness.submit(a, { signals: [memberSignal()] });
			const openedInB = onlyCase(await harness.submit(b, { signals: [memberSignal()] }));

			expect(openedInB.score).toBe(140);
			expect(await countCases(GUILD_A)).toBe(1);
			expect(await countCases(GUILD_B)).toBe(1);
		});

		test("another server can't read or review a case", async () => {
			const a = harness.server(GUILD_A);
			const { caseId } = onlyCase(await harness.submit(a, { signals: [memberSignal()] }));

			expect(await harness.store.getCase(GUILD_B, caseId)).toBeNull();
			expect(
				await harness.store.review(harness.server(GUILD_B), {
					caseId,
					verdict: "dismiss",
					moderatorId: MODERATOR_ID
				})
			).toEqual({ status: "not_found" });
			expect((await detail(GUILD_A, caseId)).case.status).toBe(DetectionCaseStatus.Open);
		});

		test("gaps and retry keys stay in their server", async () => {
			const a = harness.server(GUILD_A);
			const b = harness.server(GUILD_B);
			await harness.submit(a, {
				gaps: [
					{
						subject: { type: DetectionSubjectType.Member, id: MEMBER_ID },
						input: "profile_banner",
						reason: DetectionGapReason.Timeout
					}
				],
				signals: [memberSignal({ idempotencyKey: "shared" })]
			});
			const result = await harness.submit(b, {
				signals: [memberSignal({ idempotencyKey: "shared" })]
			});

			expect(result.signals[0]?.status).toBe("stored");
			expect((await detail(GUILD_B, onlyCase(result).caseId)).coverage.type).toBe(
				"complete"
			);
		});

		test("a server with the module off stores and evaluates nothing", async () => {
			const off = harness.server(GUILD_A, { enabled: false });
			const result = await harness.submit(off, {
				signals: [memberSignal()],
				gaps: [
					{
						subject: { type: DetectionSubjectType.Member, id: MEMBER_ID },
						input: "media",
						reason: DetectionGapReason.Timeout
					}
				]
			});

			expect(result.signals).toEqual([{ status: "disabled" }]);
			expect(result.cases).toEqual([]);
			expect(result.usedBytes).toBe(0);
			expect(await countCases(GUILD_A)).toBe(0);

			for (const table of ["DetectionSignal", "DetectionGap"] as const)
				expect(await harness.database.selectFrom(table).select("id").execute()).toEqual(
					[]
				);
		});

		test("turning the module off keeps reviews and expiry working", async () => {
			const on = harness.server(GUILD_A);
			const reviewed = onlyCase(await harness.submit(on, { signals: [memberSignal()] }));
			const left = onlyCase(
				await harness.submit(on, {
					signals: [
						memberSignal({
							subject: {
								type: DetectionSubjectType.Member,
								id: OTHER_MEMBER_ID
							}
						})
					]
				})
			);
			const off = harness.server(GUILD_A, { enabled: false });
			const review = await harness.store.review(off, {
				caseId: reviewed.caseId,
				verdict: "dismiss",
				moderatorId: MODERATOR_ID
			});

			expect(review.status).toBe("reviewed");

			harness.advance(15 * DAY);
			await harness.maintenance.run(off);

			expect((await detail(GUILD_A, left.caseId)).case.status).toBe(
				DetectionCaseStatus.Expired
			);
		});

		test("a server accepts only its own custom signals", async () => {
			const custom = {
				kind: "repaint.content.custom.toxic",
				evidence: { signal_id: "toxic", score: 3, cutoff: 2 }
			};
			const owner = harness.server(GUILD_A, {
				customSignals: [{ id: "toxic", name: "Toxic", instructions: "Insults." }]
			});
			const accepted = await harness.submit(owner, {
				signals: [messageSignal("300000000000000001", custom)]
			});

			expect(accepted.signals[0]?.status).toBe("stored");
			expect(onlyCase(accepted).score).toBe(100);

			const other = await harness.submit(harness.server(GUILD_B), {
				signals: [messageSignal("300000000000000001", custom)]
			});

			expect(other.signals[0]?.status).toBe("rejected");
			expect(await countCases(GUILD_B)).toBe(0);
		});

		test("a custom signal past the tier's limit is paused", async () => {
			const paused = harness.server(GUILD_A, {
				customSignals: [{ id: "toxic", name: "Toxic", instructions: "Insults." }],
				limits: { custom_signals: 0 }
			});
			const result = await harness.submit(paused, {
				signals: [
					messageSignal("300000000000000001", {
						kind: "repaint.content.custom.toxic",
						evidence: { signal_id: "toxic", score: 3, cutoff: 2 }
					})
				]
			});

			expect(result.signals[0]?.status).toBe("rejected");
		});

		test("the database rejects a link between two servers", async () => {
			const a = harness.server(GUILD_A);
			const { caseId } = onlyCase(await harness.submit(a, { signals: [memberSignal()] }));
			// IDs count from 1 in each server, so take one of B's that A has no signal with.
			const other = await harness.submit(harness.server(GUILD_B), {
				signals: [
					memberSignal({ kind: "test.content.weak" }),
					memberSignal({ kind: "test.content.weak", idempotencyKey: "second" })
				]
			});

			await expect(
				harness.database
					.insertInto("DetectionCaseSignal")
					.values({
						guild_id: GUILD_A,
						case_id: caseId,
						signal_id: (other.signals[1] as { signalId: number }).signalId,
						flow_id: "main",
						weight: 40,
						attached_at: harness.now()
					})
					.execute()
			).rejects.toThrow(/foreign key/);
		});
	});
});
