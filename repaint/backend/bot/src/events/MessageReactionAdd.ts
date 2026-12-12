import { Events, MessageReactionAdd as MessageReactionAddEvent } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { EventListener } from "@handlers/Events.js";
import { QuickActionManager } from "@lib/QuickActions.js";

export default class MessageReactionAdd extends EventListener<typeof Events.MessageReactionAdd> {
	public constructor() {
		super(Events.MessageReactionAdd);
	}

	public async execute(reaction: MessageReactionAddEvent): Promise<void> {
		try {
			await QuickActionManager.processReaction(reaction);
		} catch (error) {
			captureError(error, "Failed to process a message reaction for quick actions.", {
				component: "quick-actions",
				guildId: reaction.guildId,
				channelId: reaction.channelId,
				messageId: reaction.messageId,
				userId: reaction.userId
			});
		}
	}
}
