import {
	ResponseRenderResult,
	createExecutorMemberVariables,
	createInfractionVariables,
	createTargetMemberVariables
} from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member } from "@repaint/discord-core";
import { SnowflakeRegex } from "@sapphire/discord-utilities";
import {
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { InfractionManagementNotification } from "@repaint/config";
import { InfractionAction } from "@repaint/database";
import {
	MaximumMuteDuration,
	MinimumMuteDuration,
	PermanentExpirationRegex,
	parseDuration
} from "@repaint/utils";
import { resolveInfractionUsers, InfractionManager } from "@lib/infractions/Infractions.js";
import { isDiscordNotFoundError } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";
import { isCurrentPunishment, updateInfractionExpiration } from "@lib/infractions/Punishments.js";
import { InfractionActions } from "@lib/infractions/Management.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";

export default class UpdateInfractionExpiration extends Command {
	public constructor() {
		super({
			name: "update-infraction-expiration",
			category: "Moderation",
			examples: ["7d", "123456789012345678 7d"],
			defaultAliases: [
				"infraction-expiration",
				"update-case-expiration",
				"case-expiration",
				"expiration",
				"update-expiration",
				"ue"
			],
			description: "Change an infraction's expiration, or your last one's."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ModerateMembers.toString(),
			description: this.description,
			options: [
				{
					name: "expiration",
					type: ApplicationCommandOptionType.String,
					description: "The new duration or a permanent-duration keyword.",
					required: true
				},
				{
					name: "id",
					type: ApplicationCommandOptionType.String,
					description:
						"The infraction ID to update. Defaults to your last infraction.",
					required: false
				},
				{
					name: "reason",
					type: ApplicationCommandOptionType.String,
					description: "The audit-log reason for changing the punishment.",
					required: false,
					min_length: 1,
					max_length: 512
				}
			]
		};
	}

	public executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		return UpdateInfractionExpiration.execute({
			id: interaction.options.getString("id"),
			expiration: interaction.options.getString("expiration", true),
			reason: interaction.options.getString("reason"),
			executor: interaction.member,
			config
		});
	}

	public executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult> | ResponseRenderResult {
		const executor = message.member!;
		// A leading infraction ID is optional; without one, the expiration comes first.
		const id = args.getParsed(value => (SnowflakeRegex.test(value) ? value : null));
		const expiration = args.getString();

		if (!expiration)
			return config.render("update_infraction_expiration.expiration_required", {
				...createExecutorMemberVariables(executor),
				infraction_id: id
			});

		return UpdateInfractionExpiration.execute({
			id,
			expiration,
			reason: args.restString(),
			executor,
			config
		});
	}

	/**
	 * Validates and updates one infraction's expiration, or the executor's last infraction's.
	 *
	 * @param data The infraction ID or null, expiration, reason, executor, and guild configuration.
	 * @returns The rendered update result.
	 */
	public static async execute(
		data: UpdateInfractionExpirationExecutionData
	): Promise<ResponseRenderResult> {
		const { expiration, reason, executor, config } = data;

		const executorVariables = createExecutorMemberVariables(executor);
		const infraction = data.id
			? await InfractionManager.getGuildInfraction(executor.guildId, data.id)
			: await InfractionManager.getLatestExecutorInfraction(executor.guildId, executor.id);

		if (!infraction)
			return data.id
				? config.render("update_infraction_expiration.not_found", {
						...executorVariables,
						infraction_id: data.id
					})
				: config.render("update_infraction_expiration.id_required", executorVariables);

		const id = infraction.id;

		if (reason && reason.length > 512)
			return config.render("update_infraction_expiration.reason_too_long", {
				...executorVariables,
				infraction_id: id
			});

		const users = await resolveInfractionUsers(infraction);
		const variables = {
			...executorVariables,
			...createTargetMemberVariables(users.target),
			...createInfractionVariables(infraction)
		};

		if (
			infraction.action !== InfractionAction.Warn &&
			infraction.action !== InfractionAction.Mute &&
			infraction.action !== InfractionAction.Ban
		)
			return config.render("update_infraction_expiration.unsupported", variables);

		const permanent = PermanentExpirationRegex.test(expiration.trim());
		const duration = permanent ? null : parseDuration(expiration);

		if (!permanent && (duration === null || duration <= 0))
			return config.render("update_infraction_expiration.invalid_expiration", {
				...executorVariables,
				infraction_id: id,
				infraction_expiration_input: expiration
			});

		if (
			infraction.action === InfractionAction.Mute &&
			(duration === null ||
				duration < MinimumMuteDuration ||
				duration > MaximumMuteDuration)
		)
			return config.render("update_infraction_expiration.invalid_mute_expiration", {
				...executorVariables,
				infraction_id: id,
				infraction_expiration_input: expiration
			});

		if (
			infraction.action !== InfractionAction.Warn &&
			!(await isCurrentPunishment(infraction))
		)
			return config.render("update_infraction_expiration.punishment_inactive", variables);

		if (infraction.action === InfractionAction.Mute) {
			const target = await client
				.fetchGuildMember(infraction.guild_id, infraction.target_id)
				.catch(error => {
					if (isDiscordNotFoundError(error)) return null;

					throw error;
				});

			const timeout = target?.communicationDisabledUntil;

			if (!timeout || timeout.getTime() <= Date.now())
				return config.render(
					"update_infraction_expiration.target_unavailable",
					variables
				);
		}

		if (infraction.action === InfractionAction.Ban) {
			const ban = await client
				.fetchGuildBan(infraction.guild_id, infraction.target_id)
				.catch(error => {
					if (isDiscordNotFoundError(error)) return null;

					throw error;
				});

			if (!ban)
				return config.render(
					"update_infraction_expiration.punishment_inactive",
					variables
				);
		}

		const previousExpiration = infraction.expires_at ? new Date(infraction.expires_at) : null;
		const previousExpirationTimestamp = previousExpiration
			? Math.floor(previousExpiration.getTime() / 1_000)
			: null;
		const expiresAt = duration === null ? null : new Date(Date.now() + duration);
		const updated = await updateInfractionExpiration({
			infraction,
			expiresAt,
			executor,
			reason
		});
		const completeVariables = {
			...executorVariables,
			...createTargetMemberVariables(users.target),
			...createInfractionVariables(updated),
			infraction_previous_expires_at: previousExpiration?.toISOString() ?? null,
			infraction_previous_expires_timestamp: previousExpirationTimestamp,
			infraction_previous_expires_in: previousExpirationTimestamp
				? `<t:${previousExpirationTimestamp}:R>`
				: null,
			infraction_update_reason: reason
		};

		InfractionActions.sendManagementNotification({
			key: "update_infraction_expiration.user_notify",
			config,
			targetId: updated.target_id,
			notification: InfractionManagementNotification.ExpirationUpdate,
			variables: completeVariables
		});

		InfractionActions.logInfraction(
			"logging.update_infraction_expiration",
			config,
			completeVariables
		);

		return config.render("update_infraction_expiration.done", completeVariables);
	}
}

/**
 * Data required to change an infraction expiration.
 */
interface UpdateInfractionExpirationExecutionData {
	/**
	 * The infraction ID to update, or null for the executor's last infraction.
	 */
	id: string | null;

	/**
	 * The new relative expiration or permanent-duration keyword.
	 */
	expiration: string;

	/**
	 * The optional audit-log reason for the update.
	 */
	reason: string | null;

	/**
	 * The member changing the expiration.
	 */
	executor: Member;

	/**
	 * The guild configuration used to render the response.
	 */
	config: GuildConfig;
}
