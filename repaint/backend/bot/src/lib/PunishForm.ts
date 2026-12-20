import {
	LabelBuilder,
	ModalBuilder,
	StringSelectMenuBuilder,
	TextInputBuilder
} from "@discordjs/builders";
import { Snowflake, TextInputStyle } from "@discordjs/core";
import { InfractionAction } from "@repaint/database";
import {
	MessageContextMenuCommandInteraction,
	User,
	UserContextMenuCommandInteraction
} from "@repaint/discord-core";
import { client } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { isBulkDeletable } from "@lib/MessagePurge.js";
import { PURGE_PERMISSIONS } from "@lib/infractions/PunishmentPurge.js";

/**
 * The punishments the form can give, and what the names of their responses start with.
 */
export const PUNISHMENT_RESPONSES = {
	[InfractionAction.Warn]: "warn",
	[InfractionAction.Mute]: "mute",
	[InfractionAction.Kick]: "kick",
	[InfractionAction.Ban]: "ban"
} as const;

/**
 * A punishment the form can give.
 */
export type FormPunishment = keyof typeof PUNISHMENT_RESPONSES;

const PUNISHMENTS = Object.keys(PUNISHMENT_RESPONSES) as FormPunishment[];

/**
 * A command run from a message's or a member's menu.
 */
type MenuInteraction =
	MessageContextMenuCommandInteraction<"guild"> | UserContextMenuCommandInteraction<"guild">;

/**
 * Opens the form that punishes a user.
 *
 * @param interaction The menu command that asked for it.
 * @param config The server's configuration.
 * @param target Who to punish.
 * @param messageId Their message, or null when it wasn't run from one.
 */
export async function openPunishForm(
	interaction: MenuInteraction,
	config: GuildConfig,
	target: User,
	messageId: Snowflake | null
): Promise<void> {
	const actionSelect = new StringSelectMenuBuilder()
		.setCustomId("action")
		.setPlaceholder("Choose a punishment")
		.setOptions(PUNISHMENTS.map(action => ({ label: action, value: action })));

	const needsDuration = config.defaultExpirationFor(InfractionAction.Mute) === null;
	const expirationInput = new TextInputBuilder()
		.setCustomId("expiration")
		.setStyle(TextInputStyle.Short)
		.setRequired(false)
		.setMaxLength(32)
		.setPlaceholder("For example: 30m or 7d");

	const needReason = PUNISHMENTS.filter(action => config.requiresReason(action));
	const reasonInput = new TextInputBuilder()
		.setCustomId("reason")
		.setStyle(TextInputStyle.Paragraph)
		.setRequired(needReason.length === PUNISHMENTS.length)
		.setMaxLength(1_024)
		.setPlaceholder("Why is this action being taken?");
	const reasonLabel = new LabelBuilder().setLabel("Reason").setTextInputComponent(reasonInput);

	if (needReason.length && needReason.length < PUNISHMENTS.length)
		reasonLabel.setDescription(`Required for: ${needReason.join(", ")}.`);

	const labels = [
		new LabelBuilder().setLabel("Punishment").setStringSelectMenuComponent(actionSelect),
		new LabelBuilder()
			.setLabel("Duration")
			.setDescription(
				needsDuration
					? "Required for mutes. Kicks don't use it."
					: "Leave it empty for the default. Kicks don't use it."
			)
			.setTextInputComponent(expirationInput),
		reasonLabel
	];

	const customId = ["punish", target.id];

	if (messageId) customId.push(messageId);
	if (await canPurge(interaction)) {
		const purgeInput = new TextInputBuilder()
			.setCustomId("purge")
			.setStyle(TextInputStyle.Short)
			.setRequired(false)
			.setMaxLength(3)
			.setPlaceholder("For example: 10");

		customId.push("purge");
		labels.push(
			new LabelBuilder()
				.setLabel("Purge their last messages")
				.setDescription(
					messageId && isBulkDeletable(messageId)
						? "1 to 100, in this channel. Enter 1 to delete only the message you chose."
						: "1 to 100, in this channel. Leave it empty to keep them."
				)
				.setTextInputComponent(purgeInput)
		);
	}

	const modal = new ModalBuilder()
		.setCustomId(customId.join(":"))
		.setTitle(`Punish ${target.username}`.slice(0, 45))
		.addLabelComponents(...labels)
		.toJSON();

	await client.createModal(interaction, modal);
}

/**
 * Checks whether a moderator can purge messages where they opened the form.
 *
 * @param interaction The menu command.
 * @returns Whether they can.
 */
async function canPurge(interaction: MenuInteraction): Promise<boolean> {
	if (!interaction.channelId) return false;

	const channel = await client.fetchChannel(interaction.channelId).catch(() => null);
	if (!channel?.isGuildBased()) return false;

	return channel.permissionsFor(interaction.member).has(PURGE_PERMISSIONS);
}
