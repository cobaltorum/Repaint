import { ResponseRenderResult } from "@repaint/responses";
import { ButtonInteraction } from "@repaint/discord-core";
import Template from "@root/commands/Template.js";
import { Component } from "@handlers/Components.js";

export default class TemplateButton extends Component {
	public constructor() {
		super({ matches: /^template:(confirm|cancel):(\d{17,20})$/ });
	}

	public execute(interaction: ButtonInteraction<"guild">): Promise<ResponseRenderResult | null> {
		const [, action, commandId] = interaction.customId.split(":");

		return Template.answer(
			interaction,
			action === "confirm" ? "confirm" : "cancel",
			commandId!
		);
	}
}
