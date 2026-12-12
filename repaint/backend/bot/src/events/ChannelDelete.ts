import { Events, Channel } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import Lock from "@root/commands/Lock.js";
import { Logging } from "@lib/Logging.js";
import { EventListener } from "@handlers/Events.js";

export default class ChannelDelete extends EventListener<typeof Events.ChannelDelete> {
	public constructor() {
		super(Events.ChannelDelete);
	}

	public async execute(channel: Channel | null): Promise<void> {
		try {
			await Logging.channel({ event: "Delete", channel });
		} catch (error) {
			captureError(error, "Process ChannelDelete logging.", {
				guildId: channel?.isGuildBased() ? channel.guildId : undefined
			});
		}

		if (!channel) return;

		await Lock.forgetLocks(channel.id).catch((error: unknown) => {
			captureError(error, "Delete the stored locks of a deleted channel.", {
				guild_id: channel.isGuildBased() ? channel.guildId : undefined,
				channel_id: channel.id
			});
		});
	}
}
