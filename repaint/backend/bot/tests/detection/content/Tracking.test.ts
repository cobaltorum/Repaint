import { describe, expect, test } from "bun:test";
import { image } from "@typesafe-ai/sdk";
import { EmptyMessageContent } from "@repaint/utils";

import {
	ChannelHistory,
	buildScanState,
	type HistoryMessage
} from "@lib/detection/content/Tracking.js";

function message(id: string, data: Partial<HistoryMessage> = {}): HistoryMessage {
	return {
		id,
		channel_id: "channel",
		author_id: "author-1",
		content: `message ${id}`,
		attachment_urls: [],
		...data
	};
}

describe("ChannelHistory", () => {
	test("returns earlier messages in order and replaces edits in place", () => {
		const history = new ChannelHistory(10);

		for (const id of ["1", "2", "3", "4"]) history.record(message(id));
		history.replace(message("2", { content: "edited" }));

		expect(history.before("channel", "4", 2).map(entry => entry.id)).toEqual(["2", "3"]);
		expect(history.find("channel", "2")?.content).toBe("edited");
	});

	test("keeps a bounded number of messages and channels", () => {
		const history = new ChannelHistory(2, 1);

		for (const id of ["1", "2", "3"]) history.record(message(id));
		history.record(message("4", { channel_id: "other" }));

		expect(history.find("channel", "3")).toBeUndefined();
		expect(history.find("other", "4")?.id).toBe("4");
	});

	test("drops the oldest message once a channel is full", () => {
		const history = new ChannelHistory(2);

		for (const id of ["1", "2", "3"]) history.record(message(id));

		expect(history.find("channel", "1")).toBeUndefined();
		expect(history.before("channel", "3", 10).map(entry => entry.id)).toEqual(["2"]);
	});

	test("forgets a deleted message", () => {
		const history = new ChannelHistory(10);

		for (const id of ["1", "2"]) history.record(message(id));
		history.forget("channel", "1");

		expect(history.find("channel", "1")).toBeUndefined();
	});

	test("finds nothing before a message it never saw", () => {
		const history = new ChannelHistory(10);

		history.record(message("1"));

		expect(history.before("channel", "missing", 10)).toEqual([]);
	});
});

describe("buildScanState", () => {
	test("labels authors without exposing Discord IDs", () => {
		const target = message("3", { author_id: "123", content: "target" });
		const state = buildScanState(target, {
			replyChain: [message("2", { author_id: "456" })],
			recent: [
				message("1", { author_id: "456" }),
				message("0", { author_id: "123" }),
				target
			]
		});

		expect(state).toEqual({
			target: { author: "author", content: "target", attachments: 0, edited: false },
			reply_chain: [{ author: "user_1", content: "message 2", attachments: 0 }],
			recent_context: [
				{ author: "user_1", content: "message 1", attachments: 0 },
				{ author: "author", content: "message 0", attachments: 0 }
			],
			earlier_flagged: []
		});
		expect(JSON.stringify(state)).not.toContain("456");
	});

	test("attaches media frames to the target only when present", () => {
		const frame = image(new Uint8Array([0xff, 0xd8, 0xff]));
		const withMedia = buildScanState(message("1"), { media: [frame] });
		const withoutMedia = buildScanState(message("1"));

		expect((withMedia.target as { media: unknown[] }).media).toEqual([frame]);
		expect(withoutMedia.target).not.toHaveProperty("media");
	});

	test("drops placeholder content and truncates long content", () => {
		const state = buildScanState(message("1", { content: "x".repeat(5_000) }), {
			recent: [message("0", { content: EmptyMessageContent })]
		});
		const target = state.target as { content: string };

		expect(target.content).toHaveLength(4_000);
		expect((state.recent_context as { content: unknown }[])[0]!.content).toBeNull();
	});

	test("describes a profile as a profile, not a message", () => {
		const state = buildScanState(message("1", { content: "bio" }), { isProfile: true });

		expect(state.target).toEqual({
			author: "author",
			kind: "member profile, not a message",
			content: "bio"
		});
	});

	test("keeps only as many earlier flagged messages as allowed, skipping empty ones", () => {
		const state = buildScanState(message("9"), {
			earlierFlagged: [
				{ author_id: "a", content: "one" },
				{ author_id: "a", content: EmptyMessageContent },
				{ author_id: "b", content: "two" },
				{ author_id: "c", content: "three" }
			],
			limits: { characters: 500, earlierFlagged: 2 }
		});

		expect(state.earlier_flagged).toEqual([
			{ author: "user_1", content: "one" },
			{ author: "user_2", content: "two" }
		]);
	});
});
