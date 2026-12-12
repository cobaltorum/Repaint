import type Client from "../../Client.js";
import { AttachmentFlagsBitField } from "../bitfields/index.js";
import { parseStructureJSON } from "../Utils.js";
import { userFromJSON } from "../users/index.js";
import type { Attachment, AttachmentJSON, AttachmentPayload } from "./Attachment.js";
import {
	messageApplicationFromJSON,
	transformMessageApplication
} from "./ApplicationTransformers.js";

/**
 * Transforms a raw message attachment.
 *
 * @param client The client that owns the transformed attachment.
 * @param data The raw attachment data.
 * @returns The transformed attachment.
 */
export function transformAttachment(client: Client, data: AttachmentPayload): Attachment {
	const clipCreatedTimestamp = data.clip_created_at ? Date.parse(data.clip_created_at) : null;

	return {
		id: data.id,
		filename: data.filename,
		title: data.title ?? null,
		description: data.description ?? null,
		contentType: data.content_type ?? null,
		size: data.size,
		url: data.url,
		proxyUrl: data.proxy_url,
		height: data.height ?? null,
		width: data.width ?? null,
		placeholder: data.placeholder ?? null,
		placeholderVersion: data.placeholder_version ?? null,
		ephemeral: data.ephemeral ?? false,
		durationSeconds: data.duration_secs ?? null,
		waveform: data.waveform ?? null,
		flags: new AttachmentFlagsBitField(data.flags ?? 0),
		clipParticipants: (data.clip_participants ?? []).map(user =>
			client.state.users.upsert(user.id, user)
		),
		clipCreatedTimestamp,
		clipCreatedAt: clipCreatedTimestamp === null ? null : new Date(clipCreatedTimestamp),
		application: data.application
			? transformMessageApplication(client, data.application)
			: null
	};
}

/**
 * Restores a message attachment previously serialized as JSON.
 *
 * @param client The client that owns nested users.
 * @param data The parsed or stringified attachment data.
 * @returns The restored message attachment.
 */
export function attachmentFromJSON(client: Client, data: AttachmentJSON | string): Attachment {
	const attachment = parseStructureJSON(data);

	return {
		...attachment,
		flags: new AttachmentFlagsBitField(BigInt(attachment.flags)),
		clipParticipants: attachment.clipParticipants.map(user => userFromJSON(client, user)),
		clipCreatedAt:
			attachment.clipCreatedAt === null ? null : new Date(attachment.clipCreatedAt),
		application:
			attachment.application === null
				? null
				: messageApplicationFromJSON(client, attachment.application)
	};
}
