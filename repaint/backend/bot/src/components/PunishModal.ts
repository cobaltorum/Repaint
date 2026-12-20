import { MessageFlags, Snowflake } from "@discordjs/core";
import { InfractionAction } from "@repaint/database";
import { createExecutorMemberVariables } from "@repaint/responses";
import { Member, ModalSubmitInteraction, User } from "@repaint/discord-core";
import { EvidenceManager } from "@lib/infractions/Evidence.js";
import { menuFiles } from "@lib/infractions/MediaUpload.js";
import { saveMessageEvidence } from "@lib/infractions/MessageEvidence.js";
import { isBulkDeletable } from "@lib/MessagePurge.js";
import { PunishmentPurge } from "@lib/infractions/PunishmentPurge.js";
import { ModerationManager } from "@lib/infractions/Punishments.js";
import { findCommandRefusal } from "@lib/Permissions.js";
import { FormPunishment, PUNISHMENT_RESPONSES } from "@lib/PunishForm.js";
import { isDiscordNotFoundError } from "@lib/Utils.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { CommandResponse } from "@handlers/Commands.js";
import { Component } from "@handlers/Components.js";

/**
 * The form's custom ID: who to punish, the message it was opened from, and whether it can purge.
 */
const CUSTOM_ID = /^punish:(\d{17,20})(?::(\d{17,20}))?(:purge)?$/;

export default class PunishModal extends Component {
	public constructor() {
		super({ matches: CUSTOM_ID });
	}

	public async execute(
		interaction: ModalSubmitInteraction<"guild">,
		config: GuildConfig
	): Promise<CommandResponse> {
		const [, targetId = "", messageId = null, canPurge] = CUSTOM_ID.exec(
			interaction.customId
		)!;
		const { fields, member: executor } = interaction;
		const channelId = interaction.channelId!;

		await this.client.deferInteractionReply(interaction, { flags: MessageFlags.Ephemeral });

		const action = fields.getStringSelectValues("action")[0] as FormPunishment;
		const responses = PUNISHMENT_RESPONSES[action];
		if (!responses) throw new Error(`Unknown punishment "${action}".`);

		const refusal = await findCommandRefusal(
			interaction,
			config,
			messageId ? "Punish Author" : "Punish"
		);
		if (refusal) return refusal;

		const target = await this._findTarget(interaction.guildId, targetId);
		const member = target && "guildId" in target ? target : null;

		// A ban works on someone who left; the other punishments need them in the server.
		if (!target || (!member && action !== InfractionAction.Ban))
			return config.render(
				`${responses}.target_not_found`,
				createExecutorMemberVariables(executor)
			);

		// Its author may have deleted it meanwhile, which leaves the stored copy but no files.
		const message = messageId
			? await this.client.fetchChannelMessage(channelId, messageId).catch(() => null)
			: null;

		const evidence = EvidenceManager.read({
			words: [],
			files: menuFiles(message),
			executor,
			config
		});
		if (evidence.refusal) return evidence.refusal;

		const count = (canPurge && fields.getTextInputValue("purge").trim()) || null;
		// The message goes first, unless it's too old to purge.
		const repliedId = messageId && isBulkDeletable(messageId) ? messageId : null;
		const purge = await PunishmentPurge.prepare({
			count,
			channelId,
			targetId,
			repliedId,
			executor,
			config
		});
		if (purge.refusal) return purge.refusal;

		const expiration = fields.getTextInputValue("expiration").trim() || null;
		const options = {
			executor,
			config,
			reason: fields.getTextInputValue("reason").trim() || null,
			evidence: evidence.items,
			media: evidence.media,
			// Runs once they're punished, with the evidence saved before anything is deleted.
			purge:
				messageId !== null
					? async () => {
							const item = await saveMessageEvidence({
								message,
								messageId,
								authorId: targetId,
								channelId,
								config
							});
							const purged = (await purge.run?.()) ?? [];

							// A purge of only this message would repeat the same transcript.
							return repliedId && Number(count) === 1
								? [item]
								: [item, ...purged];
						}
					: purge.run
		};

		if (!member || action === InfractionAction.Ban)
			return ModerationManager.ban({ ...options, target, expiration });
		if (action === InfractionAction.Kick)
			return ModerationManager.kick({ ...options, target: member });
		if (action === InfractionAction.Mute)
			return ModerationManager.mute({ ...options, target: member, expiration });

		return ModerationManager.warn({ ...options, target: member, expiration });
	}

	/**
	 * Finds who to punish.
	 *
	 * @param guildId The server.
	 * @param userId Their ID.
	 * @returns The member, the user when they're not in the server, or null when there's no such
	 * user, as with a webhook's messages.
	 */
	private async _findTarget(
		guildId: Snowflake,
		userId: Snowflake
	): Promise<Member | User | null> {
		const ignoreMissing = (error: unknown): null => {
			if (isDiscordNotFoundError(error)) return null;

			throw error;
		};

		return (
			(await this.client.fetchGuildMember(guildId, userId).catch(ignoreMissing)) ??
			(await this.client.fetchUser(userId).catch(ignoreMissing))
		);
	}
}
