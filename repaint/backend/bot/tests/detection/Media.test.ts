import { describe, expect, test } from "vitest";
import { DetectionGapReason } from "@repaint/database";

import { MediaReference, readMedia } from "@lib/detection/content/Media.js";
import { ServiceError, ServiceTimeoutError } from "@lib/ServiceSocket.js";

const LIMITS = {
	maxBytes: 1024 * 1024,
	maxFrames: 4,
	maxFramesTotal: 8,
	maxEdge: 512,
	itemTimeoutMs: 10_000
};

const ITEMS: MediaReference[] = [
	{ url: "https://cdn.discordapp.com/attachments/1/2/a.png", source: "attachment", size: 10 },
	{ url: "https://cdn.discordapp.com/avatars/1/a.png", source: "profile", size: null }
];

/**
 * Reads media through a media service that throws the given error.
 */
function failWith(error: Error): ReturnType<typeof readMedia> {
	return readMedia(ITEMS, LIMITS, {
		send: () => Promise.reject(error)
	});
}

describe("reading media through the media service", () => {
	test("returns the frames from the reply", async () => {
		const frame = Buffer.from([0xff, 0xd8, 0xff]);
		let sent: unknown;
		const result = await readMedia(ITEMS, LIMITS, {
			send: request => {
				sent = request;
				return Promise.resolve({ frames: [frame], unchecked: 1 });
			}
		});

		expect(result).toEqual({ ok: true, frames: [frame], unchecked: 1 });
		// A profile picture is read like any other file.
		expect(sent).toEqual({
			items: [ITEMS[0], { ...ITEMS[1], source: "attachment" }],
			limits: LIMITS
		});
	});

	test("an overloaded service leaves the media unchecked as unavailable", async () => {
		expect(await failWith(new ServiceError(3, "busy"))).toEqual({
			ok: false,
			reason: DetectionGapReason.Unavailable
		});
	});

	test("a slow service leaves the media unchecked as timed out", async () => {
		expect(await failWith(new ServiceTimeoutError("media"))).toEqual({
			ok: false,
			reason: DetectionGapReason.Timeout
		});
	});

	test("a service that's down leaves the media unchecked as unavailable", async () => {
		const refused = Object.assign(new Error("connect ECONNREFUSED"), {
			code: "ECONNREFUSED"
		});

		expect(await failWith(refused)).toEqual({
			ok: false,
			reason: DetectionGapReason.Unavailable
		});
	});

	test("a request the service refuses is a failure", async () => {
		expect(await failWith(new ServiceError(1, "invalid"))).toEqual({
			ok: false,
			reason: DetectionGapReason.Failed
		});
	});
});
