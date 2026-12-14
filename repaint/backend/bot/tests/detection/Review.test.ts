import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import {
	DetectionActionStatus,
	DetectionActionType,
	MessageDeletionSource
} from "@repaint/database";
import { DetectionReview } from "@lib/detection/Review.js";
import { MESSAGES_DELETED_CODE, actionState } from "@lib/detection/Cases.js";
import {
	CHANNEL_ID,
	GUILD_A,
	HOOK_TIMEOUT_MS,
	MODERATOR_ID,
	TEST_DATABASE_URL,
	createHarness,
	messageSignal,
	Harness
} from "./Harness.js";

describe.skipIf(!TEST_DATABASE_URL)("case reviews", () => {
	let harness: Harness;
	let review: DetectionReview<{ id: string }>;

	beforeAll(async () => {
		harness = await createHarness();
		review = new DetectionReview({
			detection: harness.dependencies,
			discord: {
				claimDeletion: () => () => undefined,
				deleteMessage: async () => undefined,
				markDeleted: async () => undefined
			},
			canReview: async () => true,
			review: () => {
				throw new Error("Not used.");
			},
			settle: async () => undefined,
			canDeleteIn: async () => true,
			canPunish: async () => true,
			audit: () => undefined,
			onError: error => {
				throw error;
			}
		});
	}, HOOK_TIMEOUT_MS);

	beforeEach(() => harness.reset());

	afterAll(() => harness?.close(), HOOK_TIMEOUT_MS);

	/** Opens a reviewed case over two flagged messages. */
	const openCase = async () => {
		const result = await harness.submit(harness.server(GUILD_A), {
			signals: [messageSignal("300000000000000001"), messageSignal("300000000000000002")]
		});

		return result.cases[0]!.caseId;
	};

	const deletion = async (caseId: number) =>
		(await harness.store.getCase(GUILD_A, caseId))!.actions.find(
			action => action.type === DetectionActionType.DeleteContent
		)!;

	test("deleting from the alert marks the flow's deletion already done", async () => {
		const caseId = await openCase();

		expect((await deletion(caseId)).status).toBe(DetectionActionStatus.Proposed);

		await review.deleteMessages(GUILD_A, { id: MODERATOR_ID }, caseId);

		const action = await deletion(caseId);

		expect(action).toMatchObject({
			status: DetectionActionStatus.Cancelled,
			error_code: MESSAGES_DELETED_CODE
		});
		expect(actionState(action)).toBe("already done");
	});

	test("the flow's deletion waits until every flagged message is gone", async () => {
		const caseId = await openCase();
		const byModerator = async () => ({
			source: MessageDeletionSource.Moderator,
			actorId: MODERATOR_ID
		});

		await review.recordOutsideDeletions(
			GUILD_A,
			CHANNEL_ID,
			["300000000000000001"],
			byModerator
		);
		expect((await deletion(caseId)).status).toBe(DetectionActionStatus.Proposed);

		// Another channel's message with the same ID isn't the flagged one.
		await review.recordOutsideDeletions(
			GUILD_A,
			"400000000000000009",
			["300000000000000002"],
			byModerator
		);
		expect((await deletion(caseId)).status).toBe(DetectionActionStatus.Proposed);

		await review.recordOutsideDeletions(
			GUILD_A,
			CHANNEL_ID,
			["300000000000000002"],
			byModerator
		);
		expect((await deletion(caseId)).status).toBe(DetectionActionStatus.Cancelled);
	});
});
