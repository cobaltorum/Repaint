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

export default class MessageDeleteBulk extends EventListener<typeof Events.MessageDeleteBulk> {
	public constructor() {
		super(Events.MessageDeleteBulk);
	}

	public async execute(
		_messages: Message[],
		channelId: string,
		messageIds: string[],
		guildId: string | null
	): Promise<void> {
		try {
			if (!guildId) return;

			// Repaint's own deletions count too: a deleted message is never used as context again.
			ContentAnalysisManager.forget(guildId, channelId, messageIds);
			DetectionManager.messagesDeleted(guildId, messageIds);

			// Bulk-delete audit entries name no author, so no deleter is recorded.
			MessageReportManager.markExternallyDeleted({
				guildId,
				channelId,
				messageIds,
				isBulk: true,
				deletedAt: Date.now()
			}).catch(error =>
				captureError(error, "Mark reported messages as deleted.", { guildId })
			);

			EvidenceManager.messagesDeleted(guildId, messageIds).catch(error =>
				captureError(error, "Delete a deleted message's evidence.", { guildId })
			);

			const unmanaged = await MessageDeletionGuard.filterUnmanaged({
				guildId,
				channelId,
				messageIds
			});
			if (!unmanaged.length) return;

			DetectionManager.messagesDeletedOutside(guildId, channelId, unmanaged, true);

			await Promise.all([
				Logging.messageDeleteBulk({ guildId, channelId, messageIds: unmanaged }),
				MessageManager.markDeleted(guildId, unmanaged)
			]);
		} catch (error) {
			captureError(error, "Process MessageDeleteBulk logging.", { guildId });
		}
	}
}
