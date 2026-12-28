import { Events, Interaction } from "@repaint/discord-core";
import { captureError } from "@lib/Utils.js";
import { CommandManager } from "@handlers/CommandManager.js";
import { ComponentManager } from "@handlers/Components.js";
import { EventListener } from "@handlers/Events.js";

export default class InteractionCreate extends EventListener<typeof Events.InteractionCreate> {
	public constructor() {
		super(Events.InteractionCreate);
	}

	public async execute(interaction: Interaction): Promise<unknown> {
		if (!interaction.inGuild()) return;

		try {
			if (interaction.isApplicationCommand()) {
				await CommandManager.handleInteraction(interaction);
				return;
			}

			if (interaction.isAutocomplete()) {
				await CommandManager.handleAutocomplete(interaction);
				return;
			}

			if (interaction.isMessageComponent() || interaction.isModalSubmit()) {
				await ComponentManager.handleInteraction(interaction);
				return;
			}
		} catch (error) {
			captureError(error, "Handle a Discord interaction.", {
				guildId: interaction.guildId,
				channelId: interaction.channelId,
				interactionId: interaction.id
			});
		}
	}
}
