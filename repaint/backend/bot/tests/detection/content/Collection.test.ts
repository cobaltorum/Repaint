import { describe, expect, test } from "bun:test";
import { StickerFormatType } from "@discordjs/core";

import {
	collectMedia,
	hasAnyMedia,
	isDiscordMediaURL,
	type MediaSource
} from "@lib/detection/content/Media.js";

const CDN = "https://cdn.discordapp.com/attachments/1/2";
const Proxy = "https://images-ext-1.discordapp.net/external/abc";

function attachment(filename: string, contentType: string | null, size = 1) {
	return { url: `${CDN}/${filename}`, filename, contentType, size };
}

function embedMedia(proxyUrl: string | null) {
	return { url: "https://example.com/media", proxyUrl, contentType: null } as never;
}

function source(data: Partial<MediaSource>): MediaSource {
	return { attachments: [], embeds: [], stickerItems: [], ...data };
}

describe("isDiscordMediaURL", () => {
	test("allows only HTTPS Discord media hosts", () => {
		expect(isDiscordMediaURL(`${CDN}/a.png`)).toBe(true);
		expect(isDiscordMediaURL("https://media.discordapp.net/stickers/1.png")).toBe(true);
		expect(isDiscordMediaURL(Proxy)).toBe(true);
		expect(isDiscordMediaURL("http://cdn.discordapp.com/a.png")).toBe(false);
		expect(isDiscordMediaURL("https://cdn.discordapp.com.evil.test/a.png")).toBe(false);
		expect(isDiscordMediaURL("https://example.com/a.png")).toBe(false);
		expect(isDiscordMediaURL("not a url")).toBe(false);
	});
});

describe("collectMedia", () => {
	test("collects attachments, embed media, image stickers, then custom emojis", () => {
		const { media, unchecked } = collectMedia(
			source({
				content: "hi <:wave:100000000000000001> <a:dance:100000000000000002>",
				attachments: [
					attachment("a.png", "image/png", 10),
					attachment("b.mp4", "video/mp4")
				],
				embeds: [
					{
						video: embedMedia(`${Proxy}/gif.mp4`),
						image: null,
						thumbnail: embedMedia(`${Proxy}/thumb.png`)
					},
					{ video: null, image: null, thumbnail: embedMedia(`${Proxy}/preview.png`) }
				],
				stickerItems: [
					{ id: "1", formatType: StickerFormatType.GIF },
					{ id: "2", formatType: StickerFormatType.Lottie }
				]
			}),
			10
		);

		expect(media.map(reference => [reference.source, reference.url])).toEqual([
			["attachment", `${CDN}/a.png`],
			["attachment", `${CDN}/b.mp4`],
			["embed", `${Proxy}/gif.mp4`],
			["embed", `${Proxy}/preview.png`],
			["sticker", "https://media.discordapp.net/stickers/1.gif"],
			["emoji", "https://cdn.discordapp.com/emojis/100000000000000001.png?size=128"],
			["emoji", "https://cdn.discordapp.com/emojis/100000000000000002.gif?size=128"]
		]);
		expect(media[0]!.size).toBe(10);
		// The Lottie sticker can't be read as an image.
		expect(unchecked).toBe(1);
	});

	test("does not trust Discord's reported attachment content type", () => {
		const { media, unchecked } = collectMedia(
			source({
				attachments: [
					attachment("missing-type.png", null),
					attachment("unlabelled", null),
					attachment("binary", "application/octet-stream"),
					attachment("mislabelled.gif", "text/plain"),
					attachment("vector.svg", "image/svg+xml"),
					attachment("notes.txt", "text/plain"),
					attachment("song.mp3", "audio/mpeg"),
					attachment("doc.pdf", "application/pdf")
				]
			}),
			10
		);

		expect(media.map(reference => reference.url.slice(CDN.length + 1))).toEqual([
			"missing-type.png",
			"unlabelled",
			"binary",
			"mislabelled.gif"
		]);
		// Files that aren't media are skipped, not left unchecked.
		expect(unchecked).toBe(0);
	});

	test("falls back to an embed's thumbnail when its video is not proxied", () => {
		const { media, unchecked } = collectMedia(
			source({
				embeds: [
					{
						video: embedMedia(null),
						image: null,
						thumbnail: embedMedia(`${Proxy}/youtube.jpg`)
					}
				]
			}),
			10
		);

		expect(media.map(reference => reference.url)).toEqual([`${Proxy}/youtube.jpg`]);
		expect(unchecked).toBe(0);
	});

	test("includes every unique emoji without counting them towards the limit", () => {
		const ids = [1, 2, 3, 1, 4, 2, 5].map(id => `10000000000000000${id}`);
		const { media, unchecked } = collectMedia(
			source({
				content: ids.map(id => `<:emoji:${id}>`).join(" "),
				attachments: [
					attachment("a.png", "image/png"),
					attachment("b.png", "image/png")
				]
			}),
			1
		);

		expect(media.map(reference => reference.source)).toEqual([
			"attachment",
			"emoji",
			"emoji",
			"emoji",
			"emoji",
			"emoji"
		]);
		expect(media.slice(1).map(reference => reference.url)).toEqual(
			[1, 2, 3, 4, 5].map(
				id => `https://cdn.discordapp.com/emojis/10000000000000000${id}.png?size=128`
			)
		);
		// The second attachment is over the limit.
		expect(unchecked).toBe(1);
	});

	test("skips media hosted outside Discord, duplicates, and extras", () => {
		const { media: attachments, unchecked } = collectMedia(
			source({
				attachments: [
					{ ...attachment("a.png", "image/png"), url: "https://example.com/a.png" },
					attachment("a.png", "image/png"),
					attachment("a.png", "image/png"),
					attachment("b.png", "image/png")
				]
			}),
			1
		);

		expect(attachments.map(reference => reference.url)).toEqual([`${CDN}/a.png`]);
		// One outside Discord, and one over the limit.
		expect(unchecked).toBe(2);
	});

	test("counts embed media Discord didn't proxy as unchecked", () => {
		const collected = collectMedia(
			source({ embeds: [{ video: null, image: embedMedia(null), thumbnail: null }] }),
			10
		);

		expect(collected).toEqual({ media: [], unchecked: 1 });
		expect(hasAnyMedia(collected)).toBe(true);
	});

	test("a message with nothing to read has no media", () => {
		expect(hasAnyMedia(collectMedia(source({ content: "just words" }), 10))).toBe(false);
	});
});
