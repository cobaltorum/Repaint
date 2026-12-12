import { Events, Channel } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { Logging } from "@lib/Logging.js";
import { EventListener } from "@handlers/Events.js";
import { AdaptiveSlowmodeManager } from "@lib/AdaptiveSlowmode.js";
import { DetectionManager } from "@lib/detection/managers/DetectionManager.js";

export default class ChannelUpdate extends EventListener<typeof Events.ChannelUpdate> {
	public constructor() {
		super(Events.ChannelUpdate);
	}

	public async execute(oldChannel: Channel | null, channel: Channel): Promise<void> {
		void AdaptiveSlowmodeManager.handleChannelUpdate(channel).catch((error: unknown) => {
			captureError(error, "Release an adaptive slowmode changed by hand.", {
				guildId: channel.isGuildBased() ? channel.guildId : undefined,
				channelId: channel.id
			});
		});

		// The alert channel may have stopped being age-restricted.
		if (channel.isGuildBased()) DetectionManager.channelChanged(channel.guildId, channel.id);

		try {
			await Logging.channel({ event: "Update", channel, before: oldChannel });
		} catch (error) {
			captureError(error, "Process ChannelUpdate logging.", {
				guildId: channel?.isGuildBased() ? channel.guildId : undefined
			});
		}
	}
}
