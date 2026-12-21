import { ResponseRenderResult } from "@repaint/responses";
import { UserContextMenuCommandInteraction } from "@repaint/discord-core";
import { LabelBuilder, ModalBuilder, TextInputBuilder } from "@discordjs/builders";
import {
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody,
	TextInputStyle
} from "@discordjs/core";
import { MAX_NOTE_LENGTH } from "@root/commands/Note.js";
import { Command } from "@handlers/Commands.js";

export default class AddNote extends Command {
	public constructor() {
		super({
			name: "Add Note",
			category: "Moderation",
			acknowledgement: "reply",
			description: "Write a private moderator note on a user."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.User,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ManageMessages.toString()
		};
	}

	public async executeInteraction(
		interaction: UserContextMenuCommandInteraction<"guild">
	): Promise<ResponseRenderResult | null> {
		const target = interaction.options.getTargetUser();
		const contentInput = new TextInputBuilder()
			.setCustomId("content")
			.setStyle(TextInputStyle.Paragraph)
			.setRequired(true)
			.setMaxLength(MAX_NOTE_LENGTH);
		const contentLabel = new LabelBuilder()
			.setLabel("Note")
			.setDescription("Only moderators can see it.")
			.setTextInputComponent(contentInput);
		const modal = new ModalBuilder()
			.setCustomId(`note-add:${target.id}`)
			.setTitle(`Note on ${target.username}`.slice(0, 45))
			.addLabelComponents(contentLabel)
			.toJSON();

		await this.client.createModal(interaction, modal);
		return null;
	}
}
