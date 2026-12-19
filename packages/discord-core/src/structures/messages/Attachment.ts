import type { APIAttachment, Snowflake } from "@discordjs/core";

import type { AttachmentFlagsBitField } from "../bitfields/index.js";
import type { User } from "../users/index.js";
import type { Serialized } from "../Utils.js";
import type { MessageApplication } from "./Related.js";

/**
 * A file attached to a Discord message.
 */
export type Attachment = {
	/**
	 * The attachment ID.
	 */
	id: Snowflake;

	/**
	 * The sanitized filename.
	 */
	filename: string;

	/**
	 * The original filename when it differs from the sanitized filename.
	 */
	title: string | null;

	/**
	 * The attachment's alternative text.
	 */
	description: string | null;

	/**
	 * The attachment's media type.
	 */
	contentType: string | null;

	/**
	 * The attachment size in bytes.
	 */
	size: number;

	/**
	 * The source URL of the attachment.
	 */
	url: string;

	/**
	 * Discord's proxied URL for the attachment.
	 */
	proxyUrl: string;

	/**
	 * The attachment height for images and videos.
	 */
	height: number | null;

	/**
	 * The attachment width for images and videos.
	 */
	width: number | null;

	/**
	 * The ThumbHash placeholder for an image or video.
	 */
	placeholder: string | null;

	/**
	 * The version of the ThumbHash placeholder.
	 */
	placeholderVersion: number | null;

	/**
	 * Whether Discord will remove the attachment after its ephemeral lifetime.
	 */
	ephemeral: boolean;

	/**
	 * The duration of an audio or video attachment in seconds.
	 */
	durationSeconds: number | null;

	/**
	 * The base64-encoded sampled waveform of a voice message.
	 */
	waveform: string | null;

	/**
	 * The attachment flags.
	 */
	flags: AttachmentFlagsBitField;

	/**
	 * Users who participated in the attached stream clip.
	 */
	clipParticipants: User[];

	/**
	 * The timestamp at which the stream clip was created.
	 */
	clipCreatedTimestamp: number | null;

	/**
	 * The date at which the stream clip was created.
	 */
	clipCreatedAt: Date | null;

	/**
	 * The application associated with the stream clip.
	 */
	application: MessageApplication | null;
};

/** The JSON-safe representation of a message attachment. */
export type AttachmentJSON = Serialized<Attachment>;

/**
 * Raw attachment data accepted by the attachment transformer.
 */
export type AttachmentPayload = APIAttachment;
