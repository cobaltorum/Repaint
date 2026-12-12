import {
	ResponseRenderResult,
	createRequesterUserVariables,
	createReviewerMemberVariables
} from "@repaint/responses";
import { ButtonInteraction } from "@repaint/discord-core";
import { searchReports } from "@lib/reports/Reports.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";
import { MessageReportManager } from "@lib/reports/MessageReports.js";

/**
 * Supported report-search pagination directions.
 */
type PaginationDirection = "first" | "previous" | "next" | "last";

export default class MessageReportSearchPagination extends Component {
	public constructor() {
		super({
			matches: /^message-report-search:(first|previous|next|last):(\d{17,20}):(\d{17,20})?:(\d+)$/
		});
	}

	public async execute(
		interaction: ButtonInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		if (!MessageReportManager.isConfigured(config))
			return config.render(
				"message_report.not_configured",
				createRequesterUserVariables(interaction.user)
			);

		const [, direction, controllerId, targetId, rawPage] = interaction.customId.split(":");

		if (interaction.user.id !== controllerId)
			return config.render(
				"message_report.pagination_denied",
				createReviewerMemberVariables(interaction.member)
			);

		await this.client.deferInteractionUpdate(interaction);

		const currentPage = Number(rawPage);
		const page = MessageReportSearchPagination._resolvePage(
			direction as PaginationDirection,
			currentPage
		);

		return searchReports({
			config,
			reviewer: interaction.member,
			targetId: targetId || null,
			page
		});
	}

	/**
	 * Resolves an absolute or relative pagination destination.
	 *
	 * @param direction The selected pagination direction.
	 * @param currentPage The currently displayed page.
	 * @returns The requested destination page.
	 */
	private static _resolvePage(direction: PaginationDirection, currentPage: number): number {
		switch (direction) {
			case "first":
				return 1;
			case "previous":
				return currentPage - 1;
			case "next":
				return currentPage + 1;
			case "last":
				return Number.MAX_SAFE_INTEGER;
		}
	}
}
