import { ResponseRenderResult } from "@repaint/responses";
import { ButtonInteraction } from "@repaint/discord-core";
import ClearInfractions from "@root/commands/ClearInfractions.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";

export default class ClearInfractionsButton extends Component {
	public constructor() {
		super({ matches: /^ci:(confirm|cancel):(\d{17,20}):(\d{17,20})$/ });
	}

	public execute(
		interaction: ButtonInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const [, action, promptId, targetId] = interaction.customId.split(":");

		return ClearInfractions.answer({
			promptId: promptId!,
			action: action === "confirm" ? "confirm" : "cancel",
			targetId: targetId!,
			member: interaction.member,
			config,
			acknowledge: () => this.client.deferInteractionUpdate(interaction)
		});
	}
}
