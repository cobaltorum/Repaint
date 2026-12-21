import { Snowflake } from "@discordjs/core";
import { EvidenceKind } from "@repaint/database";
import { Message } from "@repaint/discord-core";
import { GuildConfig } from "@config/GuildConfig.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { MessageManager } from "@lib/Messages.js";
import { TranscriptManager } from "@lib/Transcripts.js";
import { captureError } from "@lib/Utils.js";
import { EvidenceItem } from "@lib/infractions/EvidenceInput.js";

/**
 * Saves a message as evidence that outlives it: a transcript of it and the ones its author sent
 * before it in the channel, deleted ones too, as many as the server chose.
 *
 * @param data The message, or null when it was deleted since, its IDs, and the server's config.
 * @returns The transcript's link, or the message's own when no transcript could be made, such as
 * when the server turned them off.
 */
export async function saveMessageEvidence(data: {
	readonly message: Message | null;
	readonly messageId: Snowflake;
	readonly authorId: Snowflake;
	readonly channelId: Snowflake;
	readonly config: GuildConfig;
}): Promise<EvidenceItem> {
	const { message, messageId, authorId, channelId, config } = data;
	const limit = config.data.infractions.message_evidence_count;

	const stored = await MessageManager.searchByAuthor({
		guildId: config.id,
		authorIds: [authorId],
		channelIds: [channelId],
		// Only older messages are found, so this includes the message itself.
		beforeId: String(BigInt(messageId) + 1n),
		afterId: null,
		limit
	}).catch(error => {
		captureError(error, "Find a message's history for evidence.", {
			guildId: config.id,
			channelId
		});

		return [];
	});

	// An old message may not be stored anymore, but Discord just sent it.
	const messages =
		message && !stored.some(({ id }) => id === messageId)
			? [MessageManager.serialize(message, config.id), ...stored].slice(0, limit)
			: stored;

	const url = await TranscriptManager.create({
		config,
		channelId,
		title: "Message evidence",
		messages
	}).catch(error => {
		if (error instanceof RangeError)
			BotErrorManager.record({
				code: "transcript_limit",
				guildId: config.id,
				channelId,
				operation: "Create a transcript for evidence."
			});
		else
			captureError(error, "Create a transcript for evidence.", {
				guildId: config.id,
				channelId
			});

		return null;
	});

	return {
		kind: EvidenceKind.Link,
		content: url ?? `https://discord.com/channels/${config.id}/${channelId}/${messageId}`
	};
}
