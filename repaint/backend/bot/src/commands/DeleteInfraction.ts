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
import { byModerator, deletedInfractionEvent, AuditLog } from "@lib/AuditLog.js";
import { client } from "@root/Runtime.js";
import { undoInfractionPunishment } from "@lib/infractions/Punishments.js";
import { InfractionActions } from "@lib/infractions/Management.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";
import { InfractionManager } from "@lib/infractions/Infractions.js";

export default class DeleteInfraction extends Command {
	public constructor() {
		super({
			name: "delete-infraction",
			category: "Moderation",
			examples: ["123456789012345678"],
			defaultAliases: [
				"delete-case",
				"remove-infraction",
				"remove-case",
				"del-infraction",
				"del-case",
				"di"
			],
			description: "Delete a stored infraction.",
			flags: [{ keys: ["undo-punishment", "undo", "u"], parseValue: false }]
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ManageGuild.toString(),
			description: this.description,
			options: [
				{
					name: "id",
					type: ApplicationCommandOptionType.Integer,
					min_value: 1,
					max_value: MAX_RECORD_ID,
					description: "The infraction ID to delete.",
					required: true
				},
				{
					name: "reason",
					type: ApplicationCommandOptionType.String,
					description: "The audit-log reason for deleting the infraction.",
					required: false,
					min_length: 1,
					max_length: 512
				},
				{
					name: "undo-punishment",
					type: ApplicationCommandOptionType.Boolean,
					description: "Undo the active Discord punishment before deletion.",
					required: false
				}
			]
		};
	}

	public executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		return DeleteInfraction.execute({
			id: interaction.options.getInteger("id", true),
			reason: interaction.options.getString("reason"),
			undoPunishment: interaction.options.getBoolean("undo-punishment") ?? false,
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
		const id = args.getId();

		if (!id)
			return config.render(
				"delete_infraction.id_required",
				createExecutorMemberVariables(executor)
			);

		return DeleteInfraction.execute({
			id,
			reason: args.restString(),
			undoPunishment: args.hasFlag("undo-punishment", "undo", "u"),
			executor,
			config
		});
	}

	/**
	 * Optionally undoes and then deletes one guild infraction.
	 *
	 * @param data The infraction ID, deletion reason, undo choice, executor, and configuration.
	 * @returns The rendered deletion result.
	 */
	public static async execute(
		data: DeleteInfractionExecutionData
	): Promise<ResponseRenderResult> {
		const { id, reason, undoPunishment, executor, config } = data;

		const executorVariables = createExecutorMemberVariables(executor);

		if (reason && reason.length > 512)
			return config.render("delete_infraction.reason_too_long", {
				...executorVariables,
				infraction_id: id
			});

		const infraction = await InfractionManager.getGuildInfraction(executor.guildId, id);

		if (!infraction)
			return config.render("delete_infraction.not_found", {
				...executorVariables,
				infraction_id: id
			});

		const targetUser = await client.fetchUser(infraction.target_id);
		const target =
			client.state.members.get(`${infraction.guild_id}:${infraction.target_id}`) ??
			targetUser;

		const variables = {
			...executorVariables,
			...createTargetMemberVariables(target),
			...createInfractionVariables(infraction),
			infraction_deletion_reason: reason,
			infraction_punishment_undone: false
		};

		let punishmentUndone = false;

		if (undoPunishment) {
			const result = await undoInfractionPunishment(infraction, executor, reason, config);

			if (result === "replaced")
				return config.render("delete_infraction.undo_replaced", variables);

			if (result === "member_left")
				return config.render("delete_infraction.undo_member_left", variables);

			punishmentUndone = result === "undone";
		}

		const deleted = await InfractionManager.deleteGuildInfraction(executor.guildId, id);

		if (!deleted)
			return config.render("delete_infraction.not_found", {
				...executorVariables,
				infraction_id: id
			});

		AuditLog.record(
			deletedInfractionEvent(deleted, byModerator(executor.id), punishmentUndone, reason)
		);

		const completeVariables = {
			...variables,
			infraction_punishment_undone: punishmentUndone
		};

		await Promise.all([
			InfractionActions.sendManagementNotification({
				key: "delete_infraction.user_notify",
				config,
				targetId: deleted.target_id,
				notification: InfractionManagementNotification.Deletion,
				variables: completeVariables
			}),
			InfractionActions.logInfraction(
				"logging.delete_infraction",
				config,
				completeVariables
			)
		]);

		return config.render("delete_infraction.done", completeVariables);
	}
}

/**
 * Data required to delete an infraction.
 */
interface DeleteInfractionExecutionData {
	/**
	 * The infraction ID to delete.
	 */
	id: number;

	/**
	 * The optional reason for deleting and undoing the infraction.
	 */
	reason: string | null;

	/**
	 * Whether to undo the active Discord punishment before deletion.
	 */
	undoPunishment: boolean;

	/**
	 * The member deleting the infraction.
	 */
	executor: Member;

	/**
	 * The guild configuration used to render the response.
	 */
	config: GuildConfig;
}
