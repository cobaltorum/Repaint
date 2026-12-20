import { ApplicationCommandOptionType, PermissionFlagsBits, Snowflake } from "@discordjs/core";
import { EvidenceKind } from "@repaint/database";
import { GuildMessage, Member } from "@repaint/discord-core";
import { ResponseRenderResult, createExecutorMemberVariables } from "@repaint/responses";
import { client } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { purgeMessages } from "@lib/MessagePurge.js";
import { createPurgeTranscript } from "@lib/QuickActions.js";
import { captureError } from "@lib/Utils.js";
import { EvidenceItem } from "@lib/infractions/EvidenceInput.js";

const MAX_PUNISHMENT_PURGE = 100;

/**
 * What deleting messages takes, for the moderator and for Repaint.
 */
export const PURGE_PERMISSIONS =
	PermissionFlagsBits.ViewChannel |
	PermissionFlagsBits.ReadMessageHistory |
	PermissionFlagsBits.ManageMessages;

/**
 * The message flag punishment commands purge with: `-m 10` deletes the target's last 10 messages
 * in the channel.
 */
export const PURGE_FLAG = {
	keys: ["messages", "m", "purge"],
	parseValue: true
};

/**
 * The slash command option punishment commands purge with.
 */
export const PURGE_OPTION = {
	name: "purge",
	type: ApplicationCommandOptionType.Integer,
	description: "Delete the target's last messages in this channel, from 1 to 100.",
	required: false,
	min_value: 1,
	max_value: MAX_PUNISHMENT_PURGE
} as const;

/**
 * A purge ready to run with a punishment, or the response refusing it.
 */
export type PreparedPurge =
	| { readonly run?: () => Promise<EvidenceItem[]>; readonly refusal?: never }
	| { readonly refusal: ResponseRenderResult; readonly run?: never };

export class PunishmentPurge {
	/**
	 * Gets the message a punishment command replies to, when it's in the same channel, so its
	 * author can be punished without naming them.
	 *
	 * @param message The command's message.
	 * @returns The replied message, or null.
	 */
	public static replied(message: GuildMessage): GuildMessage["referencedMessage"] {
		const replied = message.referencedMessage;

		return replied?.channelId === message.channelId ? replied : null;
	}

	/**
	 * Checks a purge asked for with a punishment, before the punishment runs.
	 *
	 * @param data How many messages, where, whose, the replied message to delete with them when
	 * it's the target's, who asked, and the config.
	 * @returns The purge to pass to the punishment, which starts it once the target is punished,
	 * nothing when none was asked for, or the response refusing it.
	 */
	public static async prepare(data: {
		readonly count: number | string | null;
		readonly channelId: Snowflake;
		readonly targetId: Snowflake;
		readonly repliedId: Snowflake | null;
		readonly executor: Member;
		readonly config: GuildConfig;
	}): Promise<PreparedPurge> {
		const { config, executor, targetId } = data;
		if (data.count === null) return {};

		const count = Number(data.count);
		if (!Number.isSafeInteger(count) || count < 1 || count > MAX_PUNISHMENT_PURGE)
			return { refusal: config.render("purge.punishment_invalid_count", {}) };

		const channel = await client.fetchChannel(data.channelId).catch(() => null);
		if (!channel?.isGuildBased() || channel.guildId !== config.id || !channel.isTextBased())
			return { refusal: config.render("purge.invalid_channel", {}) };

		const variables = {
			...createExecutorMemberVariables(executor),
			channel_id: channel.id,
			channel_mention: `<#${channel.id}>`,
			user_id: targetId,
			user_mention: `<@${targetId}>`,
			purge_requested: count,
			purge_scanned: 0
		};

		if (!channel.permissionsFor(executor).has(PURGE_PERMISSIONS))
			return { refusal: config.render("purge.permission_denied", variables) };

		const bot = await client.fetchGuildMember(config.id, client.user.id).catch(() => null);
		if (!bot || !channel.permissionsFor(bot).has(PURGE_PERMISSIONS))
			return { refusal: config.render("purge.bot_permission_denied", variables) };

		return { run: () => PunishmentPurge._run({ ...data, count }) };
	}

	/**
	 * Purges, and makes a transcript of what it deleted.
	 *
	 * @param data The checked purge.
	 * @returns The transcript as evidence, or nothing when there's none or the server doesn't add
	 * purges to evidence.
	 */
	private static async _run(data: {
		readonly count: number;
		readonly channelId: Snowflake;
		readonly targetId: Snowflake;
		readonly repliedId: Snowflake | null;
		readonly executor: Member;
		readonly config: GuildConfig;
	}): Promise<EvidenceItem[]> {
		const { config, executor } = data;

		try {
			const purge = await purgeMessages({
				guildId: config.id,
				channelId: data.channelId,
				authorId: data.targetId,
				triggerMessageId: data.repliedId,
				amount: data.count,
				reason: `Purge issued by @${executor.user.username} (${executor.id})`,
				actorId: executor.id
			});
			const transcriptUrl = await createPurgeTranscript({
				config,
				channelId: data.channelId,
				purge,
				title: "Punishment purge"
			});

			return transcriptUrl && config.data.infractions.purge_evidence
				? [{ kind: EvidenceKind.Link, content: transcriptUrl }]
				: [];
		} catch (error) {
			captureError(error, "Purge messages with a punishment.", {
				guildId: config.id,
				channelId: data.channelId
			});
			return [];
		}
	}
}
