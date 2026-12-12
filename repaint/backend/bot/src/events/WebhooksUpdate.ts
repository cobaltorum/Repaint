import { Events } from "@repaint/discord-core";
import { invalidateWebhook } from "@lib/Settings.js";
import { EventListener } from "@handlers/Events.js";
import { AlertChannelManager } from "@lib/detection/managers/Discord.js";
import { DetectionManager } from "@lib/detection/managers/DetectionManager.js";

export default class WebhooksUpdate extends EventListener<typeof Events.WebhooksUpdate> {
	public constructor() {
		super(Events.WebhooksUpdate);
	}

	public async execute(guildId: string, channelId: string): Promise<void> {
		AlertChannelManager.invalidate(guildId, channelId);
		DetectionManager.channelChanged(guildId, channelId);

		return invalidateWebhook(guildId, channelId);
	}
}
