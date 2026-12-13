import { MessageFlags } from "@discordjs/core";
import {
	ACTION_BUTTON_PREFIX,
	ACTION_SELECT_PREFIX,
	ResponseRenderResult,
	decodeAction,
	getResponseAction
} from "@repaint/responses";
import { ButtonInteraction, StringSelectMenuInteraction } from "@repaint/discord-core";
import { executeBanRequestAction } from "@root/components/BanRequestButton.js";
import { executeMessageReportAction } from "@root/components/MessageReportActionSelect.js";
import { renderUserInfo } from "@root/commands/UserInfo.js";
import { BanRequestReviewAction } from "@lib/BanRequests.js";
import { executeDetectionCaseAction } from "@lib/detection/managers/Dashboard.js";
import { client } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component } from "@handlers/Components.js";

/** A button or dropdown interaction that runs an action. */
type ActionInteraction = ButtonInteraction<"guild"> | StringSelectMenuInteraction<"guild">;

/** Runs one built-in action for whoever clicked. */
type ActionHandler = (
	interaction: ActionInteraction,
	config: GuildConfig,
	target: string
) => Promise<ResponseRenderResult | null>;

/** The code behind each built-in action. Permissions are checked by the code each one reuses. */
const Handlers: Readonly<Record<string, ActionHandler>> = {
	"report.resolve": (interaction, config, target) =>
		executeMessageReportAction(interaction, config, target, "review", "resolve"),
	"report.disregard": (interaction, config, target) =>
		executeMessageReportAction(interaction, config, target, "review", "disregard"),
	"report.delete_message": (interaction, config, target) =>
		executeMessageReportAction(interaction, config, target, "delete", "original"),
	"report.delete_reference": (interaction, config, target) =>
		executeMessageReportAction(interaction, config, target, "delete", "reference"),
	"report.warn": (interaction, config, target) =>
		executeMessageReportAction(interaction, config, target, "punish", "Warn"),
	"report.mute": (interaction, config, target) =>
		executeMessageReportAction(interaction, config, target, "punish", "Mute"),
	"report.kick": (interaction, config, target) =>
		executeMessageReportAction(interaction, config, target, "punish", "Kick"),
	"report.ban": (interaction, config, target) =>
		executeMessageReportAction(interaction, config, target, "punish", "Ban"),
	"ban_request.accept": (interaction, config, target) =>
		executeBanRequestAction(interaction, config, target, BanRequestReviewAction.Accept),
	"ban_request.deny": (interaction, config, target) =>
		executeBanRequestAction(interaction, config, target, BanRequestReviewAction.Deny),
	"ban_request.disregard": (interaction, config, target) =>
		executeBanRequestAction(interaction, config, target, BanRequestReviewAction.Disregard),
	"case.confirm": (interaction, config, target) =>
		executeDetectionCaseAction(interaction, config, target, { kind: "confirm" }),
	"case.dismiss": (interaction, config, target) =>
		executeDetectionCaseAction(interaction, config, target, { kind: "dismiss" }),
	"case.delete_messages": (interaction, config, target) =>
		executeDetectionCaseAction(interaction, config, target, { kind: "delete" }),
	"case.warn": (interaction, config, target) =>
		executeDetectionCaseAction(interaction, config, target, {
			kind: "punish",
			action: "Warn"
		}),
	"case.mute": (interaction, config, target) =>
		executeDetectionCaseAction(interaction, config, target, {
			kind: "punish",
			action: "Mute"
		}),
	"case.kick": (interaction, config, target) =>
		executeDetectionCaseAction(interaction, config, target, {
			kind: "punish",
			action: "Kick"
		}),
	"case.ban": (interaction, config, target) =>
		executeDetectionCaseAction(interaction, config, target, {
			kind: "punish",
			action: "Ban"
		}),
	"message.dismiss": async interaction => {
		await client.deferInteractionUpdate(interaction);
		// Only a message only the clicker sees can go; anything else stays as it was.
		if (interaction.message.flags.has(MessageFlags.Ephemeral))
			await client.deleteInteractionReply(interaction.applicationId, interaction.token);

		return null;
	},
	"user.info": async (interaction, config, target) => {
		await client.deferInteractionReply(interaction, {
			flags: MessageFlags.Ephemeral
		});

		return renderUserInfo(
			interaction.guildId,
			target || interaction.user.id,
			config,
			interaction.member
		);
	}
};

/**
 * Routes buttons and dropdown options built from a message's `$action` to the built-in action
 * they name. Any message can use them, including custom commands.
 */
export default class ResponseAction extends Component {
	public constructor() {
		super({ matches: new RegExp(`^(?:${ACTION_BUTTON_PREFIX}|${ACTION_SELECT_PREFIX})`) });
	}

	public async execute(
		interaction: ActionInteraction,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const encoded = interaction.isStringSelectMenu()
			? (interaction.values[0] ?? "")
			: interaction.customId;
		const invocation = decodeAction(encoded);
		const handler = invocation ? Handlers[invocation.action] : undefined;

		if (!invocation || !handler || !getResponseAction(invocation.action))
			throw new Error(`Unknown message action "${encoded}".`);

		return handler(interaction, config, invocation.target);
	}
}
