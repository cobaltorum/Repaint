import { MessageFlags } from "@discordjs/core";
import { ButtonInteraction } from "@repaint/discord-core";
import Purge from "@root/commands/Purge.js";
import { findCommandRefusal } from "@lib/Permissions.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";

export default class PurgeFromButton extends Component {
	public constructor() {
		super({
			matches: /^purge-from:(confirm|cancel):(\d{17,20}):(\d{17,20})(?::(\d{17,20}))?$/
		});
	}

	/**
	 * Purges from a message on when confirmed, then removes the confirmation, which only the
	 * moderator who asked can see.
	 *
	 * @param interaction The pressed button.
	 * @param config The configuration for the interaction's guild.
	 * @returns Null, since the outcome is sent as its own message.
	 */
	public async execute(
		interaction: ButtonInteraction<"guild">,
		config: GuildConfig
	): Promise<null> {
		const [, action, fromId, beforeId, userId = null] = interaction.customId.split(":");

		await this.client.deferInteractionUpdate(interaction);

		if (action === "confirm") {
			const response =
				(await findCommandRefusal(
					interaction,
					config,
					userId ? "Purge User From Here" : "Purge From Here"
				)) ??
				(await Purge.purgeFrom({
					fromId: fromId!,
					beforeId: beforeId!,
					userId,
					channelId: interaction.channelId!,
					executor: interaction.member,
					config
				}));

			if (response.status === "ready")
				await this.client.createInteractionFollowUp(interaction, {
					...response.body,
					flags: Number(response.body.flags ?? 0) | MessageFlags.Ephemeral
				});
		}

		await this.client
			.deleteInteractionReply(interaction.applicationId, interaction.token)
			.catch(() => null);

		return null;
	}
}
