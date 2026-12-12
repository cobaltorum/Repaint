import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { DetectionCaseStatus, DetectionSubjectType } from "@repaint/database";

import { CleanupPlan } from "@lib/Storage.js";

import {
	AUTONOMOUS_FLOW,
	DAY,
	GUILD_A,
	GUILD_B,
	HOOK_TIMEOUT_MS,
	HOUR,
	MODERATOR_ID,
	OTHER_MEMBER_ID,
	REVIEWED_FLOW,
	TEST_DATABASE_URL,
	createHarness,
	memberSignal,
	messageSignal,
	Harness,
	ServerSetup
} from "./Harness.js";

describe.skipIf(!TEST_DATABASE_URL)("detection storage", () => {
	let harness: Harness;

	beforeAll(async () => {
		harness = await createHarness();
	}, HOOK_TIMEOUT_MS);

	beforeEach(() => harness.reset());

	afterAll(() => harness?.close(), HOOK_TIMEOUT_MS);

	const server = (setup?: ServerSetup) => harness.server(GUILD_A, setup);

	/** What a server's rows add up to, which its recorded usage must always equal. */
	const measuredBytes = async (guildId: string) => {
		let total = 0;

		for (const table of [
			"DetectionSignal",
			"DetectionCase",
			"DetectionCaseEvent",
			"DetectionAction",
			"DetectionGap",
			"DetectionFlowDay",
			"DetectionKindDay"
		] as const) {
			const rows = await harness.database
				.selectFrom(table)
				.select("size")
				.where("guild_id", "=", guildId)
				.execute();

			total += rows.reduce((sum, row) => sum + row.size, 0);
		}

		return total;
	};

	const expectUsageToMatch = async (guildId = GUILD_A) => {
		expect(await harness.store.usage(guildId)).toBe(await measuredBytes(guildId));
	};

	const signals = () =>
		harness.database.selectFrom("DetectionSignal").selectAll().orderBy("id").execute();

	const cases = () =>
		harness.database.selectFrom("DetectionCase").selectAll().orderBy("id").execute();

	const content = { text: "x".repeat(5_000) };
	const weakWithContent = () => memberSignal({ kind: "test.content.weak", content });

	test("counts every row, and gives the room back when rows go", async () => {
		const context = server({ flows: [AUTONOMOUS_FLOW, { ...REVIEWED_FLOW, id: "second" }] });
		const result = await harness.submit(context, {
			signals: [messageSignal("300000000000000001"), weakWithContent()],
			gaps: [
				{
					subject: { type: DetectionSubjectType.Member, id: OTHER_MEMBER_ID },
					input: "avatar",
					reason: "Timeout"
				}
			]
		});
		await expectUsageToMatch();

		const open = result.cases.find(row => row.status === DetectionCaseStatus.Open)!;
		await harness.store.review(context, {
			caseId: open.caseId,
			verdict: "dismiss",
			moderatorId: MODERATOR_ID
		});
		await expectUsageToMatch();

		harness.advance(15 * DAY);
		await harness.maintenance.run(context);
		await expectUsageToMatch();
		expect(await harness.store.usage(GUILD_A)).toBeGreaterThan(0);
	});

	test("keeps servers' usage apart", async () => {
		await harness.submit(server(), { signals: [memberSignal()] });

		expect(await harness.store.usage(GUILD_B)).toBe(0);
	});

	test("near the quota, stores signals without content and says so", async () => {
		const context = server({ limits: { detection_storage_bytes: 6_000 } });
		const result = await harness.submit(context, {
			signals: [memberSignal({ content })]
		});

		expect(result.signals[0]?.status).toBe("stored_without_content");
		expect(result.isStorageFull).toBe(true);
		// The flow keeps working, and the case shows what is missing.
		const detail = (await harness.store.getCase(GUILD_A, result.cases[0]!.caseId, {
			includeContent: true
		}))!;

		expect(detail.signals[0]).toMatchObject({ content: null, hasContent: false });
		expect(detail.coverage).toEqual({
			type: "partial",
			gaps: [{ input: "evidence_content", reason: "StorageFull" }]
		});
		await expectUsageToMatch();
	});

	test("at the quota, refuses signals but still allows reviews", async () => {
		const roomy = server();
		const opened = await harness.submit(roomy, { signals: [memberSignal()] });
		const full = server({
			limits: { detection_storage_bytes: await harness.store.usage(GUILD_A) }
		});
		const refused = await harness.submit(full, { signals: [memberSignal()] });

		expect(refused.signals).toEqual([{ status: "refused" }]);
		expect(refused.isStorageFull).toBe(true);
		expect(await signals()).toHaveLength(1);

		const review = await harness.store.review(full, {
			caseId: opened.cases[0]!.caseId,
			verdict: "confirm",
			moderatorId: MODERATOR_ID
		});

		expect(review.status).toBe("reviewed");
		await expectUsageToMatch();
	});

	describe("retention", () => {
		const longOpen = { limits: { case_age_days: 60 } } as const;

		test("deletes unused signals past retention", async () => {
			const context = server();
			await harness.submit(context, { signals: [weakWithContent()] });
			harness.advance(13 * DAY);
			await harness.maintenance.run(context);

			expect(await signals()).toHaveLength(1);

			harness.advance(2 * DAY);
			await harness.maintenance.run(context);

			expect(await signals()).toHaveLength(0);
			await expectUsageToMatch();
		});

		test("removes content from closed cases but keeps their history", async () => {
			const context = server({ flows: [AUTONOMOUS_FLOW] });
			const result = await harness.submit(context, {
				signals: [memberSignal({ content })]
			});
			harness.advance(15 * DAY);

			expect((await harness.maintenance.run(context)).strippedSignals).toBe(1);

			const detail = (await harness.store.getCase(GUILD_A, result.cases[0]!.caseId, {
				includeContent: true
			}))!;

			expect(detail.signals[0]).toMatchObject({ content: null, hasContent: false });
			expect(detail.signals[0]?.content_removed_at).toEqual(harness.now());
			expect(detail.events.length).toBeGreaterThan(0);
			await expectUsageToMatch();
		});

		test("keeps content while a case is open", async () => {
			const context = server(longOpen);
			await harness.submit(context, { signals: [memberSignal({ content })] });
			harness.advance(40 * DAY);
			await harness.maintenance.run(context);

			expect((await signals())[0]?.content).toEqual(content);
		});

		test("removes content after 14 days even when signals are kept for 30", async () => {
			const context = server({ limits: { signal_retention_days: 30 } });
			await harness.submit(context, { signals: [weakWithContent()] });
			harness.advance(15 * DAY);
			await harness.maintenance.run(context);
			const [signal] = await signals();

			expect(signal).toMatchObject({ content: null, content_size: 0 });
			await expectUsageToMatch();
		});

		test("finds the servers with work due", async () => {
			await harness.submit(server(), { signals: [memberSignal()] });
			await harness.submit(harness.server(GUILD_B), { signals: [weakWithContent()] });
			const before = new Date(harness.now().getTime() - HOUR);

			expect(await harness.maintenance.findDueGuilds(before)).toEqual([]);

			harness.advance(DAY + HOUR);

			expect(await harness.maintenance.findDueGuilds(before)).toEqual([GUILD_A]);
		});
	});

	describe("cleanup", () => {
		const plan = (
			targetBytes: number,
			overrides: Partial<CleanupPlan> = {}
		): CleanupPlan => ({
			targetBytes,
			createdBefore: null,
			shouldBypassOverflow: false,
			...overrides
		});

		/** One open case, one closed case with content, and one unused expired signal. */
		const fill = async () => {
			const context = server();
			const open = await harness.submit(context, {
				signals: [memberSignal({ content })]
			});
			const other = {
				type: DetectionSubjectType.Member,
				id: OTHER_MEMBER_ID
			};
			const closed = await harness.submit(context, {
				signals: [memberSignal({ subject: other, content })]
			});
			await harness.store.review(context, {
				caseId: closed.cases[0]!.caseId,
				verdict: "dismiss",
				moderatorId: MODERATOR_ID
			});
			await harness.submit(context, {
				signals: [
					memberSignal({
						kind: "test.content.weak",
						subject: {
							type: DetectionSubjectType.Member,
							id: "200000000000000009"
						},
						expiresAt: new Date(harness.now().getTime() + 1_000)
					})
				]
			});
			harness.advance(HOUR);

			return {
				context,
				openId: open.cases[0]!.caseId,
				closedId: closed.cases[0]!.caseId
			};
		};

		const snapshot = async () => ({
			signals: (await signals()).length,
			withContent: (await signals()).filter(signal => signal.content !== null).length,
			cases: (await cases()).length
		});

		test("removes expired unused signals first", async () => {
			const { context } = await fill();
			const usage = await harness.store.usage(GUILD_A);
			const outcome = await harness.maintenance.cleanup(context, plan(usage - 1));

			expect(outcome.isTargetReached).toBe(true);
			expect(await snapshot()).toEqual({ signals: 2, withContent: 2, cases: 2 });
			await expectUsageToMatch();
		});

		test("then removes closed cases' content, before any case", async () => {
			const { context } = await fill();
			const usage = await harness.store.usage(GUILD_A);
			await harness.maintenance.cleanup(context, plan(usage - 3_000));

			expect(await snapshot()).toEqual({ signals: 2, withContent: 1, cases: 2 });
			await expectUsageToMatch();
		});

		test("then whole closed cases, and never an open one", async () => {
			const { context, openId } = await fill();
			const outcome = await harness.maintenance.cleanup(context, plan(0));

			expect(outcome.isTargetReached).toBe(false);
			expect((await cases()).map(row => row.id)).toEqual([openId]);
			// The deleted case's signal is still live, so it stays, without its content.
			expect(await snapshot()).toEqual({ signals: 2, withContent: 1, cases: 1 });
			expect(outcome.remainingBytes).toBe(await measuredBytes(GUILD_A));
			await expectUsageToMatch();

			harness.advance(DAY);
			await harness.maintenance.cleanup(context, plan(0));

			// Once expired it goes too. The open case's expired signal stays with its case.
			expect(await snapshot()).toEqual({ signals: 1, withContent: 1, cases: 1 });
			await expectUsageToMatch();
		});

		test("never lets a deleted case's signal count again for its flow", async () => {
			const { context } = await fill();
			await harness.maintenance.cleanup(context, plan(0));
			const result = await harness.submit(context, {
				signals: [
					memberSignal({
						kind: "test.content.weak",
						subject: { type: DetectionSubjectType.Member, id: OTHER_MEMBER_ID }
					})
				]
			});

			expect(result.cases).toHaveLength(0);
		});

		test("keeps a closed case with an action still waiting", async () => {
			const context = server({ flows: [AUTONOMOUS_FLOW] });
			const result = await harness.submit(context, { signals: [memberSignal()] });
			await harness.maintenance.cleanup(context, plan(0));

			expect((await cases()).map(row => row.id)).toEqual([result.cases[0]!.caseId]);
		});

		test("respects the rule's age unless it may remove newer data", async () => {
			const { context } = await fill();
			const createdBefore = harness.now().getTime() - DAY;

			expect(
				(await harness.maintenance.cleanup(context, plan(0, { createdBefore })))
					.deletedCount
			).toBe(0);
			expect(
				(
					await harness.maintenance.cleanup(
						context,
						plan(0, { createdBefore, shouldBypassOverflow: true })
					)
				).deletedCount
			).toBeGreaterThan(0);
		});

		test("touches only its own server", async () => {
			await fill();
			await harness.submit(harness.server(GUILD_B, { flows: [AUTONOMOUS_FLOW] }), {
				signals: [memberSignal({ content })]
			});
			const before = await measuredBytes(GUILD_B);
			await harness.maintenance.cleanup(server(), plan(0));

			expect(await measuredBytes(GUILD_B)).toBe(before);
		});
	});
});
