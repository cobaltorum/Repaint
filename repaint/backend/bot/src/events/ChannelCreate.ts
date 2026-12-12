import { Events, Channel } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { Logging } from "@lib/Logging.js";
import { EventListener } from "@handlers/Events.js";

export default class ChannelCreate extends EventListener<typeof Events.ChannelCreate> {
	public constructor() {
		super(Events.ChannelCreate);
	}

	public async execute(channel: Channel): Promise<void> {
		try {
			await Logging.channel({ event: "Create", channel });
		} catch (error) {
			captureError(error, "Process ChannelCreate logging.", {
				guildId: channel?.isGuildBased() ? channel.guildId : undefined
			});
		}
	}
}
