import { Events, GuildMessage } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { ContentAnalysisManager } from "@lib/detection/managers/ContentAnalysisManager.js";
import { AutomodManager } from "@lib/Automod.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";
import { EventListener } from "@handlers/Events.js";
import { Logging } from "@lib/Logging.js";

export default class MessageUpdate extends EventListener<typeof Events.MessageUpdate> {
	public constructor() {
		super(Events.MessageUpdate);
	}

	public async execute(oldMessage: GuildMessage | null, message: GuildMessage): Promise<void> {
		// We should NEVER be able to receive a DM message due to having the intent disabled.
		if (!message.inGuild()) return;

		// Discord adds a link's embed in an update that isn't an edit. Its media is scanned too,
		// without holding up anything else.
		if (message.editedTimestamp === null && message.embeds.length)
			void ContentAnalysisManager.observeEmbeds(message).catch(error => {
				captureError(error, "Queue a message's late embeds for content scanning.", {
					guildId: message.guildId,
					channelId: message.channelId,
					messageId: message.id
				});
			});

		// A quick edit raises the risk of what follows it in its channel, and where a server asks,
		// the new text is scanned.
		if (!message.author.bot && message.editedTimestamp !== null)
			void ContentAnalysisManager.observeEdit(message, oldMessage).catch(error => {
				captureError(error, "Queue a message's edit for content scanning.", {
					guildId: message.guildId,
					channelId: message.channelId,
					messageId: message.id
				});
			});

		try {
			if (!message.author.bot && message.editedTimestamp !== null) {
				const config = await ConfigManager.getGuildConfig(message.guildId);
				await AutomodManager.process(message, config, true);
			}
		} catch (error) {
			captureError(error, "Inspect an edited message against automod.", {
				guildId: message.guildId,
				channelId: message.channelId,
				messageId: message.id
			});
		}

		try {
			if (message.editedTimestamp !== null) {
				const config = await ConfigManager.getGuildConfig(message.guildId);
				await MessageReportManager.recordEdit(message, config);
			}
		} catch (error) {
			captureError(error, "Record the edit of a reported message.", {
				guildId: message.guildId,
				channelId: message.channelId,
				messageId: message.id
			});
		}

		try {
			await Logging.messageUpdate({ oldMessage, message });
		} catch (error) {
			captureError(error, "Process MessageUpdate logging.", {
				guildId: message.guildId,
				channelId: message.channelId
			});
		}
	}
}
