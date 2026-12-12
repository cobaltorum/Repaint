import { describe, expect, test } from "bun:test";
import { MessageReferenceType } from "@discordjs/core";

import { collectMedia, linkableMedia, withForwardedMedia } from "@lib/detection/content/Media.js";
import {
	FORWARDED_LABEL,
	getMessageAttachmentURLs,
	getMessageText,
	getReplyReferenceId
} from "@lib/Utils.js";

const CDN = "https://cdn.discordapp.com/attachments/1/2";

function attachment(filename: string) {
	return { url: `${CDN}/${filename}`, filename, contentType: "image/png", size: 1 };
}

function snapshot(content: string, attachments: ReturnType<typeof attachment>[] = []) {
	return { content, attachments, embeds: [], stickerItems: [] };
}

/** A forward: Discord leaves the forwarding message empty and stores the content in snapshots. */
const Forward = {
	content: "",
	attachments: [],
	embeds: [],
	stickerItems: [],
	messageSnapshots: [snapshot("free nitro here", [attachment("scam.png")])]
};

describe("getMessageText", () => {
	test("includes forwarded text, labelled so readers know it was forwarded", () => {
		expect(getMessageText(Forward)).toBe(`${FORWARDED_LABEL}\nfree nitro here`);
	});

	test("leaves the label out for matching", () => {
		expect(getMessageText(Forward, false)).toBe("free nitro here");
	});

	test("keeps a message's own text first", () => {
		expect(
			getMessageText({
				content: "look",
				messageSnapshots: [snapshot("forwarded"), snapshot("")]
			})
		).toBe(`look\n\n${FORWARDED_LABEL}\nforwarded`);
	});
});

describe("forwarded media", () => {
	test("is scanned and stored with the forward", () => {
		expect(
			collectMedia(withForwardedMedia(Forward), 4).media.map(media => media.url)
		).toEqual([`${CDN}/scam.png`]);
		expect(getMessageAttachmentURLs(Forward)).toEqual([`${CDN}/scam.png`]);
	});

	test("joins the forward's text with the message's own", () => {
		expect(withForwardedMedia({ ...Forward, content: "look at this" }).content).toBe(
			"look at this\nfree nitro here"
		);
	});

	test("can be linked from a case, without custom emoji", () => {
		const withEmoji = {
			...Forward,
			content: "<:pepe:123456789012345678>",
			messageSnapshots: [snapshot("", [attachment("scam.png")])]
		};

		expect(linkableMedia(withEmoji).map(media => media.source)).toEqual(["attachment"]);
	});
});

describe("getReplyReferenceId", () => {
	test("treats replies as replies and forwards as not", () => {
		const reference = (type: MessageReferenceType) =>
			getReplyReferenceId({ messageReference: { type, messageId: "1" } });

		expect(reference(MessageReferenceType.Default)).toBe("1");
		expect(reference(MessageReferenceType.Forward)).toBeNull();
		expect(getReplyReferenceId({ messageReference: null })).toBeNull();
	});
});
