import { Events, GuildMessage } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { CommandManager } from "@handlers/CommandManager.js";
import { EventListener } from "@handlers/Events.js";
import { AdaptiveSlowmodeManager } from "@lib/AdaptiveSlowmode.js";
import { AutomodManager } from "@lib/Automod.js";
import { ContentAnalysisManager } from "@lib/detection/managers/ContentAnalysisManager.js";
import { HighlightManager } from "@lib/Highlights.js";
import { RiskManager } from "@lib/detection/managers/RiskManager.js";
import { AltLinkManager } from "@lib/detection/managers/AltLinkManager.js";

export default class MessageCreate extends EventListener<typeof Events.MessageCreate> {
	public constructor() {
		super(Events.MessageCreate);
	}

	public async execute(message: GuildMessage): Promise<unknown> {
		// We should NEVER be able to receive a DM message due to having the intent disabled.
		if (!message.inGuild()) return;

		try {
			// Neither is waited for. Bots are the usual senders of what alt patterns read.
			RiskManager.messageSent(message);
			AltLinkManager.messageSent(message);

			// Scanning never delays or stops anything else done with the message. It also keeps
			// bots' messages, as context for later scans.
			void ContentAnalysisManager.observe(message).catch(error => {
				captureError(error, "Queue a message for content scanning.", {
					guildId: message.guildId,
					channelId: message.channelId
				});
			});

			if (message.author.bot) return;

			const config = await ConfigManager.getGuildConfig(message.guildId);

			AdaptiveSlowmodeManager.handleMessage(message, config);

			void HighlightManager.process(message, config).catch(error => {
				captureError(error, "Process a highlight notification.", {
					guildId: message.guildId,
					channelId: message.channelId
				});
			});

			const automod = await AutomodManager.process(message, config);
			if (automod.blocked) return;

			await CommandManager.handleMessage(message, config);
			return;
		} catch (error) {
			captureError(error, "Process a message command.", {
				guildId: message.guildId,
				channelId: message.channelId,
				messageId: message.id
			});
		}
	}
}
