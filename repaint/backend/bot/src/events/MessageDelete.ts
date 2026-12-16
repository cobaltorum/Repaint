import { Events, Message } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { EventListener } from "@handlers/Events.js";
import { ContentAnalysisManager } from "@lib/detection/managers/ContentAnalysisManager.js";
import { DetectionManager } from "@lib/detection/managers/DetectionManager.js";
import { EvidenceManager } from "@lib/infractions/Evidence.js";
import { Logging } from "@lib/Logging.js";
import { MessageManager } from "@lib/Messages.js";
import { MessageDeletionGuard } from "@lib/MessageDeletions.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";

export default class MessageDelete extends EventListener<typeof Events.MessageDelete> {
	public constructor() {
		super(Events.MessageDelete);
	}

	public async execute(
		_message: Message | null,
		channelId: string,
		messageId: string,
		guildId: string | null
	): Promise<void> {
		try {
			if (!guildId) return;

			// Repaint's own deletions count too: a deleted message is never used as context again.
			ContentAnalysisManager.forget(guildId, channelId, [messageId]);
			DetectionManager.messagesDeleted(guildId, [messageId]);

			// Runs beside logging and is never awaited, so logs are not delayed by blame lookups.
			// It runs before the deletion guard so Repaint's own deletions update reports too.
			MessageReportManager.markExternallyDeleted({
				guildId,
				channelId,
				messageIds: [messageId],
				isBulk: false,
				deletedAt: Date.now()
			}).catch(error =>
				captureError(error, "Mark a reported message as deleted.", { guildId })
			);

			EvidenceManager.messagesDeleted(guildId, [messageId]).catch(error =>
				captureError(error, "Delete a deleted message's evidence.", { guildId })
			);

			const unmanaged = await MessageDeletionGuard.filterUnmanaged({
				guildId,
				channelId,
				messageIds: [messageId]
			});

			if (!unmanaged.length) return;

			DetectionManager.messagesDeletedOutside(guildId, channelId, unmanaged, false);

			await Promise.all([
				Logging.messageDelete({ guildId, channelId, messageId }),
				MessageManager.markDeleted(guildId, [messageId])
			]);
		} catch (error) {
			captureError(error, "Process MessageDelete logging.", { guildId });
		}
	}
}
