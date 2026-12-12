import { ResponseRenderResult, createExecutorMemberVariables } from "@repaint/responses";
import { ButtonInteraction } from "@repaint/discord-core";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";
import Note, { NotePaginationDirection } from "@root/commands/Note.js";

export default class NoteListPagination extends Component {
	public constructor() {
		super({ matches: /^nl:(f|p|n|l):(\d{17,20}):(\d{17,20}):(\d+)$/ });
	}

	public async execute(
		interaction: ButtonInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const [, direction, controllerId, targetId, rawPage] = interaction.customId.split(":");

		if (interaction.user.id !== controllerId)
			return config.render(
				"note.pagination_denied",
				createExecutorMemberVariables(interaction.member)
			);

		const currentPage = Number(rawPage);

		if (!Number.isSafeInteger(currentPage) || currentPage < 1)
			throw new Error("Received an invalid note pagination page.");

		const target = await this.client.fetchUser(targetId!);

		await this.client.deferInteractionUpdate(interaction);

		return Note.renderList({
			target,
			controller: interaction.member,
			page: Note.resolvePage(direction as NotePaginationDirection, currentPage),
			config
		});
	}
}
