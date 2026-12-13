import { ResponseRenderResult } from "@repaint/responses";
import { ButtonInteraction } from "@repaint/discord-core";
import { ClearOpen } from "@lib/ClearOpen.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";

export default class ClearOpenButton extends Component {
	public constructor() {
		super({ matches: /^clear-open:(reports|ban_requests):(confirm|cancel):(\d{17,20})$/ });
	}

	public execute(
		interaction: ButtonInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const [, kind, action, promptId] = interaction.customId.split(":");

		return ClearOpen.answer({
			promptId: promptId!,
			kind: kind === "reports" ? "reports" : "ban_requests",
			action: action === "confirm" ? "confirm" : "cancel",
			member: interaction.member,
			config,
			acknowledge: () => this.client.deferInteractionUpdate(interaction)
		});
	}
}
