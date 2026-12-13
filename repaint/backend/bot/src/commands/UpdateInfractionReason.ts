import {
	ResponseRenderResult,
	createExecutorMemberVariables,
	createInfractionVariables,
	createTargetMemberVariables
} from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member } from "@repaint/discord-core";
import {
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { MAX_RECORD_ID } from "@repaint/database";
import { InfractionManagementNotification } from "@repaint/config";
import { client } from "@root/Runtime.js";
import { InfractionActions } from "@lib/infractions/Management.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";
import { InfractionManager } from "@lib/infractions/Infractions.js";

export default class UpdateInfractionReason extends Command {
	public constructor() {
		super({
			name: "update-infraction-reason",
			category: "Moderation",
			examples: ["Updated reason", "123456789012345678 Updated reason"],
			defaultAliases: [
				"infraction-reason",
				"update-case-reason",
				"case-reason",
				"reason",
				"ur"
			],
			description: "Change the reason stored on an infraction, or on your last one."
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
					name: "reason",
					type: ApplicationCommandOptionType.String,
					description: "The new infraction reason.",
					required: true,
					min_length: 1,
					max_length: 1_024
				},
				{
					name: "id",
					type: ApplicationCommandOptionType.Integer,
					min_value: 1,
					max_value: MAX_RECORD_ID,
					description:
						"The infraction ID to update. Defaults to your last infraction.",
					required: false
				}
			]
		};
	}

	public executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		return UpdateInfractionReason.execute({
			id: interaction.options.getInteger("id"),
			reason: interaction.options.getString("reason", true),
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
		// A leading infraction ID is optional, so it needs its # to tell it from a reason that
		// starts with a number.
		const id = args.getId(true);
		const reason = args.restString();

		if (!reason)
			return config.render("update_infraction_reason.reason_required", {
				...createExecutorMemberVariables(executor),
				infraction_id: id
			});

		return UpdateInfractionReason.execute({ id, reason, executor, config });
	}

	/**
	 * Updates one infraction reason, or the executor's last infraction's, and renders the result.
	 *
	 * @param data The infraction ID or null, new reason, executor, and guild configuration.
	 * @returns The rendered update result.
	 */
	public static async execute(
		data: UpdateInfractionReasonExecutionData
	): Promise<ResponseRenderResult> {
		const { id, reason, executor, config } = data;

		const executorVariables = createExecutorMemberVariables(executor);

		if (reason.length > 1_024)
			return config.render("update_infraction_reason.reason_too_long", {
				...executorVariables,
				infraction_id: id
			});

		const previous = id
			? await InfractionManager.getGuildInfraction(executor.guildId, id)
			: await InfractionManager.getLatestExecutorInfraction(executor.guildId, executor.id);

		if (!previous)
			return id
				? config.render("update_infraction_reason.not_found", {
						...executorVariables,
						infraction_id: id
					})
				: config.render("update_infraction_reason.id_required", executorVariables);

		const updated = await InfractionManager.updateInfractionReason(
			executor.guildId,
			previous.id,
			reason
		);

		if (!updated)
			return config.render("update_infraction_reason.not_found", {
				...executorVariables,
				infraction_id: previous.id
			});

		const targetUser = await client.fetchUser(updated.target_id);
		const target =
			client.state.members.get(`${updated.guild_id}:${updated.target_id}`) ?? targetUser;
		const variables = {
			...executorVariables,
			...createTargetMemberVariables(target),
			...createInfractionVariables(updated),
			infraction_previous_reason: previous.reason
		};

		InfractionActions.sendManagementNotification({
			key: "update_infraction_reason.user_notify",
			config,
			targetId: updated.target_id,
			notification: InfractionManagementNotification.ReasonUpdate,
			variables
		});

		InfractionActions.logInfraction("logging.update_infraction_reason", config, variables);

		return config.render("update_infraction_reason.done", variables);
	}
}

/**
 * Data required to change an infraction reason.
 */
interface UpdateInfractionReasonExecutionData {
	/**
	 * The infraction ID to update, or null for the executor's last infraction.
	 */
	id: number | null;

	/**
	 * The replacement reason.
	 */
	reason: string;

	/**
	 * The member changing the reason.
	 */
	executor: Member;

	/**
	 * The guild configuration used to render the response.
	 */
	config: GuildConfig;
}
