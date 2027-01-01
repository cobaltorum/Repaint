import type { EmbedJSON, MessageComponentJSON } from "./Discord.js";
import { z } from "zod";

export type { EmbedJSON, MessageComponentJSON };

/** The largest uncompressed transcript accepted by either application. */
export const MAX_TRANSCRIPT_BYTES = 16 * 1_024 * 1_024;

/** The largest encrypted transcript served by the viewer. */
export const MAX_ENCRYPTED_TRANSCRIPT_BYTES = 8 * 1_024 * 1_024;

/** A random 192-bit transcript identifier encoded without URL padding. */
export const TranscriptIdSchema = z.string().regex(/^[A-Za-z0-9_-]{32}$/);

/** Author appearance resolved when a transcript is generated, not when a message was sent. */
export const TranscriptAuthorSchema = z.object({
	id: z.string(),
	name: z.string().max(256),
	username: z.string().max(256),
	avatarUrl: z.string().nullable(),
	color: z.string().nullable(),
	bot: z.boolean()
});

/** An immutable message captured in a transcript. */
export interface TranscriptMessage {
	/** The original Discord message identifier. */
	id: string;
	/** The profile in the transcript's author dictionary. */
	authorId: string;
	/** The channel the message was sent in; absent in older transcripts. */
	channelId?: string;
	/** The message creation time in UTC. */
	createdAt: string;
	/** Original Discord markdown, without mention substitution. */
	content: string;
	/** The referenced message, if it could be recovered from stored messages. */
	referenceId: string | null;
	/** Whether this message is present only to provide reply context. */
	context: boolean;
	/** Original attachment links. */
	attachmentUrls: string[];
	/**
	 * The saved copy of each attachment, in the same order as `attachmentUrls`. Null means the
	 * attachment wasn't saved and only its Discord link remains. Missing in older transcripts.
	 */
	media?: (TranscriptAttachmentMedia | null)[];
	/** Serialized Client embeds. */
	embeds: EmbedJSON[];
	/** Serialized Client message components, including Components V2. */
	components: MessageComponentJSON[];
	/** The first recorded sticker, when present. */
	stickerId: string | null;
}

/** The encrypted document consumed by the React viewer. */
export interface TranscriptDocument {
	/** The stored payload format. */
	version: 1;
	/** The identifier authenticated alongside the encrypted payload. */
	id: string;
	/** A short description of the operation that produced the transcript. */
	title: string;
	/** The source guild's Discord ID; absent in older transcripts. */
	guildId?: string;
	/** The guild name resolved at generation time. */
	guildName: string;
	/** The source channel's Discord ID; absent in older transcripts. */
	channelId?: string;
	/** The channel name resolved at generation time, or a summary when messages span channels. */
	channelName: string;
	/** Channel names resolved at generation time, by ID; absent in older transcripts. */
	channels?: Record<string, string>;
	/** The transcript creation time in UTC. */
	createdAt: string;
	/** The last time this transcript may be retrieved, or null when it has no time limit. */
	expiresAt: string | null;
	/** The immutable author appearances used by this transcript. */
	authors: Record<string, z.infer<typeof TranscriptAuthorSchema>>;
	/** Names used to display channel, role, and user mentions. */
	mentions: Record<string, string>;
	/**
	 * Captured messages, ordered from oldest to newest. When they span channels, each channel's
	 * messages are kept together, in the order of each channel's oldest message.
	 */
	messages: TranscriptMessage[];
}

/**
 * A transcript attachment's saved copy, or why it wasn't saved.
 */
export const TranscriptAttachmentMediaSchema = z.union([
	/** Saved in Repaint's storage under this media ID. */
	z.object({ id: z.string().regex(/^\d{1,20}:\d{1,20}$/) }),
	/** Not saved because the server's media storage was full. */
	z.object({ unsaved: z.literal("storage_full") })
]);

/** A transcript attachment's saved copy, or why it wasn't saved. */
export type TranscriptAttachmentMedia = z.infer<typeof TranscriptAttachmentMediaSchema>;

/** A lightweight envelope check after authenticated decryption. Nested content remains untrusted. */
export const TranscriptDocumentSchema = z.object({
	version: z.literal(1),
	id: TranscriptIdSchema,
	title: z.string().max(256),
	guildId: z
		.string()
		.regex(/^\d{1,20}$/)
		.optional(),
	guildName: z.string().max(256),
	channelId: z
		.string()
		.regex(/^\d{1,20}$/)
		.optional(),
	channelName: z.string().max(256),
	channels: z.record(z.string().regex(/^\d{1,20}$/), z.string().max(256)).optional(),
	createdAt: z.iso.datetime(),
	expiresAt: z.iso.datetime().nullable(),
	authors: z.record(z.string(), TranscriptAuthorSchema),
	mentions: z.record(z.string(), z.string().max(256)),
	messages: z
		.array(
			z.object({
				id: z.string(),
				authorId: z.string(),
				channelId: z
					.string()
					.regex(/^\d{1,20}$/)
					.optional(),
				createdAt: z.iso.datetime(),
				content: z.string().max(16_000),
				referenceId: z.string().nullable(),
				context: z.boolean(),
				attachmentUrls: z.array(z.string()).max(32),
				media: z.array(TranscriptAttachmentMediaSchema.nullable()).max(32).optional(),
				embeds: z.array(z.custom<EmbedJSON>(isObject)).max(10),
				components: z.array(z.custom<MessageComponentJSON>(isObject)).max(40),
				stickerId: z.string().nullable()
			})
		)
		.max(1_000)
});

/**
 * Checks whether a serialized value has an object shape without validating its nested fields.
 *
 * @param value - The unknown value supplied to the shallow embed/component schema check.
 * @returns Whether the value is a non-null object other than an array.
 */
function isObject(value: unknown): boolean {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Filters archived link and media URLs to HTTPS sources without embedded credentials.
 *
 * @param value - The captured URL, or an absent value for unavailable media.
 * @returns The normalized HTTPS URL, or null when missing, malformed, or unsupported.
 */
export function safeTranscriptUrl(value: string | null | undefined): string | null {
	if (!value) return null;

	try {
		const url = new URL(value);
		return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
	} catch {
		return null;
	}
}
