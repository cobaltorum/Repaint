import { MessageFlags } from "@discordjs/core";
import { ResponseRenderResult } from "@repaint/responses";
import { ModalSubmitInteraction } from "@repaint/discord-core";
import Note from "@root/commands/Note.js";
import { findCommandRefusal } from "@lib/Permissions.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";

export default class NoteAddModal extends Component {
	public constructor() {
		super({ matches: /^note-add:(\d{17,20})$/ });
	}

	public async execute(
		interaction: ModalSubmitInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		await this.client.deferInteractionReply(interaction, { flags: MessageFlags.Ephemeral });

		const refusal = await findCommandRefusal(interaction, config, "Add Note");
		if (refusal) return refusal;

		return Note.add(
			await this.client.fetchUser(interaction.customId.split(":")[1]!),
			interaction.fields.getTextInputValue("content"),
			interaction.member,
			config
		);
	}
}
