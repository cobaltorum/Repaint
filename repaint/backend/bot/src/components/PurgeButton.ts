import { ResponseRenderResult } from "@repaint/responses";
import { ButtonInteraction } from "@repaint/discord-core";
import Purge from "@root/commands/Purge.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";

export default class PurgeButton extends Component {
	public constructor() {
		super({ matches: /^purge:(confirm|cancel):(\d{17,20})$/ });
	}

	public async execute(
		interaction: ButtonInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const [, action, promptId] = interaction.customId.split(":");

		const response = await Purge.answer({
			promptId: promptId!,
			isConfirmed: action === "confirm",
			member: interaction.member,
			config,
			acknowledge: () => this.client.deferInteractionUpdate(interaction)
		});

		// The component manager only deletes errors, but the command's replies can be set to go too.
		const ttl = config.outputDeleteAfterMs("purge");

		if (response && response.type !== "error" && ttl !== null)
			setTimeout(async () => {
				await this.client
					.deleteInteractionReply(interaction.applicationId, interaction.token)
					.catch(() => null);
			}, ttl).unref();

		return response;
	}
}
