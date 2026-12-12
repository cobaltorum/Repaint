import { ResponseRenderResult, createExecutorMemberVariables } from "@repaint/responses";
import { ButtonInteraction } from "@repaint/discord-core";
import { resolveInfractionAction, resolveInfractionSource } from "@lib/infractions/Infractions.js";
import { renderInfractionList } from "@lib/infractions/Management.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";

/**
 * Supported infraction-list pagination directions.
 */
type PaginationDirection = "f" | "p" | "n" | "l";

export default class InfractionListPagination extends Component {
	public constructor() {
		super({
			matches: /^il:(f|p|n|l):(\d{17,20}):(\d{17,20}):(\*|\d{17,20}):(\*|[A-Za-z]+):(\*|[A-Za-z]+):(\d+)$/
		});
	}

	public async execute(
		interaction: ButtonInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const [
			,
			direction,
			controllerId,
			targetId,
			rawModeratorId,
			rawAction,
			rawSource,
			rawPage
		] = interaction.customId.split(":");

		if (interaction.user.id !== controllerId)
			return config.render(
				"list_infractions.pagination_denied",
				createExecutorMemberVariables(interaction.member)
			);

		const action = rawAction === "*" ? null : resolveInfractionAction(rawAction!);
		const source = rawSource === "*" ? null : resolveInfractionSource(rawSource!);
		const moderatorId = rawModeratorId === "*" ? null : rawModeratorId!;
		if ((rawAction !== "*" && !action) || (rawSource !== "*" && !source))
			throw new Error("Received invalid infraction pagination filters.");

		const currentPage = Number(rawPage);

		if (!Number.isSafeInteger(currentPage) || currentPage < 1)
			throw new Error("Received an invalid infraction pagination page.");

		const target = await this.client.fetchUser(targetId!);
		const page = InfractionListPagination._resolvePage(
			direction as PaginationDirection,
			currentPage
		);

		await this.client.deferInteractionUpdate(interaction);

		return renderInfractionList({
			guildId: interaction.guildId,
			target,
			controller: interaction.member,
			action,
			source,
			moderatorId,
			page,
			config
		});
	}

	/**
	 * Resolves the destination page selected by a pagination button.
	 *
	 * @param direction The selected navigation direction.
	 * @param currentPage The currently displayed page.
	 * @returns The requested page number.
	 */
	private static _resolvePage(direction: PaginationDirection, currentPage: number): number {
		switch (direction) {
			case "f":
				return 1;
			case "p":
				return currentPage - 1;
			case "n":
				return currentPage + 1;
			case "l":
				return Number.MAX_SAFE_INTEGER;
		}
	}
}
