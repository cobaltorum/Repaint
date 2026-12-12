import { createHash } from "node:crypto";
import { FormattingPatterns, ImageSize, StickerFormatType } from "@discordjs/core";
import { CDN, StickerExtension } from "@discordjs/rest";
import { Attachment, Embed, StickerItem } from "@repaint/discord-core";
import { DetectionGapReason } from "@repaint/database";
import { env } from "@root/Env.js";
import {
	resolveServiceAddress,
	ServiceError,
	ServiceSocket,
	ServiceTimeoutError
} from "@lib/ServiceSocket.js";

/**
 * The most media one request to the media service may name.
 */
export const MAX_MEDIA_ITEMS = 110;

/**
 * The hosts Discord serves attachments, stickers, and emojis from.
 */
const MEDIA_HOSTS: ReadonlySet<string> = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

/**
 * Discord's proxy for images embedded from other sites.
 */
const EXTERNAL_PROXY_HOST = /^images-ext-\d+\.discordapp\.net$/;

/**
 * The media service's protocol version, checked when the bot connects.
 */
const MEDIA_PROTOCOL_VERSION = 1;

/**
 * The media service's request opcodes.
 */
const MediaOperation = {
	Frames: 2,
	Print: 3
} as const;

/**
 * How long reading a message's media may take, in milliseconds.
 */
const FRAMES_TIMEOUT_MS = 45_000;

/**
 * How long the media service may take beyond a print's own timeout, in milliseconds.
 */
const PRINT_MARGIN_MS = 5_000;

/**
 * Checks that a URL is one of Discord's media links, the only ones the media service downloads.
 *
 * @param url The URL.
 * @returns Whether it uses HTTPS on one of Discord's media hosts.
 */
export function isDiscordMediaURL(url: string): boolean {
	let parsed: URL;

	try {
		parsed = new URL(url);
	} catch {
		return false;
	}

	return (
		parsed.protocol === "https:" &&
		!parsed.port &&
		!parsed.username &&
		!parsed.password &&
		(MEDIA_HOSTS.has(parsed.hostname) || EXTERNAL_PROXY_HOST.test(parsed.hostname))
	);
}

/**
 * One piece of media the media service reads.
 */
export interface MediaItem {
	/** The Discord-hosted URL it's downloaded from. */
	readonly url: string;

	/** Where it appeared in the message. */
	readonly source: "attachment" | "embed" | "sticker" | "emoji";

	/** The size Discord reports in bytes, if it does. */
	readonly size: number | null;
}

/**
 * The limits on reading a message's media.
 */
export interface MediaLimits {
	/** The largest file downloaded, in bytes. */
	readonly maxBytes: number;

	/** The most frames read from one piece of media. */
	readonly maxFrames: number;

	/** The most frames read from the whole message. */
	readonly maxFramesTotal: number;

	/** The longest edge of a frame, in pixels. */
	readonly maxEdge: number;

	/** How long one piece of media may take, in milliseconds. */
	readonly itemTimeoutMs: number;
}

/**
 * The bot's connection to the media service.
 */
export class MediaClient {
	/**
	 * The connection to the service.
	 */
	private readonly _socket = new ServiceSocket({
		name: "media",
		address: resolveServiceAddress(
			"media",
			env.MEDIA_SOCKET,
			env.MEDIA_TCP,
			env.SERVICE_TOKEN
		),
		protocolVersion: MEDIA_PROTOCOL_VERSION,
		timeoutMs: FRAMES_TIMEOUT_MS
	});

	/**
	 * Connects and checks the service speaks this client's protocol.
	 */
	public connect(): Promise<void> {
		return this._socket.connect();
	}

	/**
	 * Closes the connection and fails the requests waiting on it.
	 */
	public close(): void {
		this._socket.close();
	}

	/**
	 * Reads media into JPEG frames.
	 *
	 * @param request The media and the limits.
	 * @returns The frames, and how many items weren't fully read.
	 */
	public async frames(request: {
		items: MediaItem[];
		limits: MediaLimits;
	}): Promise<{ frames: Buffer[]; unchecked: number }> {
		const { limits } = request;
		const [frames, unchecked] = (await this._socket.request(MediaOperation.Frames, [
			request.items.map(item => [item.url, item.source, item.size]),
			[
				limits.maxBytes,
				limits.maxFrames,
				limits.maxFramesTotal,
				limits.maxEdge,
				limits.itemTimeoutMs
			]
		])) as [Uint8Array[], number];

		return {
			frames: frames.map(frame =>
				Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength)
			),
			unchecked
		};
	}

	/**
	 * Fingerprints a picture, such as an avatar.
	 *
	 * @param url The picture's Discord URL.
	 * @param maxBytes The largest file downloaded.
	 * @param timeoutMs How long reading it may take.
	 * @returns The print, or null when the picture is too plain to compare.
	 */
	public async print(url: string, maxBytes: number, timeoutMs: number): Promise<string | null> {
		return (await this._socket.request(
			MediaOperation.Print,
			[url, maxBytes, timeoutMs],
			timeoutMs + PRINT_MARGIN_MS
		)) as string | null;
	}
}

/**
 * The connection to the media service, once one is needed.
 */
let connecting: Promise<MediaClient> | null = null;

/**
 * Connects to the media service over its local socket. A failed connection is tried afresh next
 * time.
 *
 * @returns The connected client.
 */
export function mediaService(): Promise<MediaClient> {
	connecting ??= (async () => {
		const media = new MediaClient();

		await media.connect();
		return media;
	})().catch((error: unknown) => {
		connecting = null;
		throw error;
	});

	return connecting;
}

/**
 * Closes the connection to the media service, where there is one.
 *
 * @returns A promise that resolves once it's closed.
 */
export async function closeMediaService(): Promise<void> {
	const open = connecting;

	connecting = null;

	if (open) (await open).close();
}

/**
 * Builds Discord CDN URLs for emojis and stickers.
 */
const DISCORD_CDN = new CDN();

/**
 * Content types Discord reports for images and videos.
 */
const MEDIA_CONTENT_TYPE = /^(?:image|video)\//;

/**
 * File extensions of media that can be scanned, for when Discord reports a missing or wrong type.
 */
const MEDIA_EXTENSION = /\.(?:png|apng|jpe?g|jfif|gif|webp|avif|bmp|mp4|m4v|mov|webm|avi)$/i;

/**
 * Matches every custom emoji in message content.
 */
const CUSTOM_EMOJI = new RegExp(FormattingPatterns.Emoji, "g");

/**
 * The size emojis are downloaded at. They're scanned as small tiles, so more is wasted.
 */
const EMOJI_SIZE: ImageSize = 128;

/**
 * Sticker formats with a downloadable image. Lottie stickers are vector animations.
 */
const STICKER_EXTENSIONS: Partial<Record<StickerFormatType, StickerExtension>> = {
	[StickerFormatType.PNG]: "png",
	[StickerFormatType.APNG]: "png",
	[StickerFormatType.GIF]: "gif"
};

/**
 * A piece of media attached to or embedded in a message.
 */
export interface MediaReference {
	/** The Discord-hosted URL it's downloaded from. */
	readonly url: string;

	/** Where it appeared in the message. */
	readonly source: "attachment" | "embed" | "sticker" | "emoji" | "profile";

	/** The size Discord reports in bytes, if it does. */
	readonly size: number | null;
}

/**
 * A message's media.
 */
export interface CollectedMedia {
	/** The media to read, in message order, then the custom emojis. */
	readonly media: readonly MediaReference[];

	/** How many pieces of media can't be read: past the limit, not on Discord, or unreadable. */
	readonly unchecked: number;
}

/**
 * The parts of a message that can carry media.
 */
export interface MediaSource {
	/** The message's content, which may hold custom emojis. */
	readonly content?: string;

	/** Its attachments. */
	readonly attachments: readonly Pick<Attachment, "url" | "filename" | "contentType" | "size">[];

	/** Its embeds. */
	readonly embeds: readonly Pick<Embed, "image" | "thumbnail" | "video">[];

	/** The stickers sent with it. */
	readonly stickerItems: readonly Pick<StickerItem, "id" | "formatType">[];
}

/**
 * A message whose forwarded messages can carry media too.
 */
export interface ForwardingMediaSource extends MediaSource {
	/** The messages it forwards. */
	readonly messageSnapshots: readonly MediaSource[];
}

/**
 * Combines a message's media with the media of the messages it forwards. Discord keeps a
 * forward's attachments, embeds, and stickers in its snapshots, so a forward would otherwise look
 * empty.
 *
 * @param message The message.
 * @returns One media source, with the message's own media first.
 */
export function withForwardedMedia(message: ForwardingMediaSource): MediaSource {
	const sources = [message, ...message.messageSnapshots];

	return {
		content: sources
			.map(source => source.content)
			.filter(Boolean)
			.join("\n"),
		attachments: sources.flatMap(source => source.attachments),
		embeds: sources.flatMap(source => source.embeds),
		stickerItems: sources.flatMap(source => source.stickerItems)
	};
}

/**
 * Lists the media in a message. Any attachment that may be media is included, since Discord's
 * reported type can be wrong, and its bytes decide later. Embeds use the first of their video,
 * image, and thumbnail that Discord proxies. Custom emojis come last and don't count toward the
 * limit, because they're small and scanned together as one image. Media listed twice is included
 * once.
 *
 * @param message The message.
 * @param limit The most pieces of media besides emojis.
 * @returns The media to read, and how many pieces can't be.
 */
export function collectMedia(message: MediaSource, limit: number): CollectedMedia {
	const references = new Map<string, MediaReference>();
	let unchecked = 0;
	const add = (url: string, source: MediaReference["source"], size: number | null): void => {
		if (!isDiscordMediaURL(url)) unchecked += 1;
		else if (!references.has(url)) references.set(url, { url, source, size });
	};

	for (const attachment of message.attachments)
		if (isPotentialMedia(attachment)) add(attachment.url, "attachment", attachment.size);

	for (const embed of message.embeds) {
		const candidates = [embed.video, embed.image, embed.thumbnail];
		const proxied = candidates.find(candidate => candidate?.proxyUrl)?.proxyUrl;

		if (proxied) add(proxied, "embed", null);
		// Media Discord doesn't proxy would have to be fetched from its own host.
		else if (candidates.some(candidate => candidate?.url)) unchecked += 1;
	}

	for (const sticker of message.stickerItems) {
		const extension = STICKER_EXTENSIONS[sticker.formatType];

		if (extension) add(DISCORD_CDN.sticker(sticker.id, extension), "sticker", null);
		else unchecked += 1;
	}

	const media = [...references.values()];

	unchecked += Math.max(0, media.length - limit);
	media.splice(limit);

	const emojis = new Set<string>();

	for (const { groups } of message.content?.matchAll(CUSTOM_EMOJI) ?? []) {
		if (!groups?.id) continue;

		emojis.add(
			DISCORD_CDN.emoji(groups.id, {
				extension: groups.animated ? "gif" : "png",
				size: EMOJI_SIZE
			})
		);
	}

	return {
		media: [
			...media,
			...[...emojis].map(url => ({ url, source: "emoji" as const, size: null }))
		],
		unchecked
	};
}

/**
 * Checks whether a message has media, read or not.
 *
 * @param media The message's media.
 * @returns Whether it has any.
 */
export function hasAnyMedia(media: CollectedMedia): boolean {
	return media.media.length > 0 || media.unchecked > 0;
}

/**
 * Lists the files an alert may link: exactly what a scan of the message collects, from the same
 * places and in the same form, so their keys match. Custom emojis are left out.
 *
 * @param message The message as it is now.
 * @returns The files.
 */
export function linkableMedia(message: ForwardingMediaSource): readonly MediaReference[] {
	return collectMedia(withForwardedMedia(message), Number.POSITIVE_INFINITY).media.filter(
		reference => reference.source !== "emoji"
	);
}

/**
 * Names a file Discord hosts by where it is, leaving out the signature that changes each time
 * Discord hands out its link. Only a hash is kept, since the file's name is the member's own.
 *
 * @param url The file's URL.
 * @returns The key.
 */
export function mediaKey(url: string): string {
	const { origin, pathname } = new URL(url);

	return createHash("sha256").update(`${origin}${pathname}`).digest("base64url").slice(0, 22);
}

/**
 * Checks whether an attachment may hold an image or video. The file extension counts too, since
 * Discord sometimes leaves out an attachment's type or gets it wrong, and attachments without a
 * meaningful type are included. SVG files are skipped, since they're drawings made of text.
 *
 * @param attachment The attachment.
 * @returns Whether it may be media.
 */
function isPotentialMedia(attachment: MediaSource["attachments"][number]): boolean {
	const contentType = attachment.contentType?.toLowerCase().split(";")[0]?.trim() || null;

	if (contentType?.startsWith("image/svg")) return false;
	if (contentType && MEDIA_CONTENT_TYPE.test(contentType)) return true;
	if (MEDIA_EXTENSION.test(attachment.filename)) return true;

	return !contentType || contentType === "application/octet-stream";
}

/**
 * A message's frames, or why there are none.
 */
export type PreparedMedia =
	| {
			/** Marks frames. */
			readonly ok: true;

			/** The frames, in message order. */
			readonly frames: readonly Buffer[];

			/** How many pieces of media weren't read, in part or at all. */
			readonly unchecked: number;
	  }
	| { readonly ok: false; readonly reason: DetectionGapReason };

/**
 * What reading media works with.
 */
export interface MediaClientDependencies {
	/**
	 * Asks the media service to read media.
	 *
	 * @param request The media and the limits.
	 * @returns The frames, and how many items weren't fully read.
	 */
	send(request: {
		items: MediaItem[];
		limits: MediaLimits;
	}): Promise<{ frames: Buffer[]; unchecked: number }>;
}

/**
 * Gets the frames of a message's media. A media service that can't answer leaves the media
 * unchecked, never clean.
 *
 * @param items The media to read.
 * @param limits The limits on reading it.
 * @param dependencies What reaches the media service.
 * @returns The frames, or why there are none.
 */
export async function readMedia(
	items: readonly MediaReference[],
	limits: MediaLimits,
	dependencies: MediaClientDependencies
): Promise<PreparedMedia> {
	const asked = items.slice(0, MAX_MEDIA_ITEMS);

	try {
		const reply = await dependencies.send({
			// To the media service a profile's picture is a file like any other.
			items: asked.map(item => ({
				...item,
				source: item.source === "profile" ? ("attachment" as const) : item.source
			})),
			limits
		});

		return {
			ok: true,
			frames: reply.frames,
			unchecked: reply.unchecked + (items.length - asked.length)
		};
	} catch (error) {
		return { ok: false, reason: failureReason(error) };
	}
}

/**
 * Gets why a failed request left media unchecked.
 *
 * @param error What the request threw.
 * @returns The reason.
 */
function failureReason(error: unknown): DetectionGapReason {
	if (error instanceof ServiceTimeoutError) return DetectionGapReason.Timeout;
	if (!(error instanceof ServiceError)) return DetectionGapReason.Unavailable;

	// 3 means the service is reading as much media as it can.
	return error.code === 3 ? DetectionGapReason.Unavailable : DetectionGapReason.Failed;
}
