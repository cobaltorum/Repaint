import {
	ResponseRenderResult,
	createBanRequestVariables,
	createRequesterUserVariables,
	createTargetUserVariables
} from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member, User } from "@repaint/discord-core";
import {
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { PermanentExpirationRegex, parseDuration } from "@repaint/utils";
import { isDiscordNotFoundError } from "@lib/Utils.js";
import { hasRoleHierarchy } from "@lib/Permissions.js";
import { client } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";
import { BanRequestManager } from "@lib/BanRequests.js";

export default class Request extends Command {
	public constructor() {
		super({
			name: "request",
			category: "Moderation",
			examples: ["ban @member 7d Repeated harassment"],
			description: "Request a moderation action."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			description: this.description,
			default_member_permissions: PermissionFlagsBits.ModerateMembers.toString(),
			options: [
				{
					name: "ban",
					type: ApplicationCommandOptionType.Subcommand,
					description: "Request a ban for a user.",
					options: [
						{
							name: "target",
							type: ApplicationCommandOptionType.User,
							description: "The user to request a ban for.",
							required: true
						},
						{
							name: "duration",
							type: ApplicationCommandOptionType.String,
							description:
								"The requested ban duration, or a permanent expiration.",
							required: false
						},
						{
							name: "reason",
							type: ApplicationCommandOptionType.String,
							description: "The reason for the ban request.",
							required: false,
							min_length: 1,
							max_length: 1_024
						}
					]
				}
			]
		};
	}

	public async executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		if (!BanRequestManager.isConfigured(config))
			return config.render(
				"ban_request.not_configured",
				createRequesterUserVariables(interaction.user)
			);

		const target = interaction.options.getUser("target", true);
		const duration = interaction.options.getString("duration");
		const reason = interaction.options.getString("reason");

		return Request._execute({
			target,
			reason,
			config,
			duration,
			requester: interaction.member
		});
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const requester = message.member!;
		const requesterVariables = createRequesterUserVariables(requester.user);

		if (!BanRequestManager.isConfigured(config))
			return config.render("ban_request.not_configured", requesterVariables);

		const action = args.getString()?.toLowerCase();

		if (action !== "ban") return null; // Unknown subcommands are ignored.

		if (args.finished)
			return config.render("ban_request.target_required", requesterVariables);

		const target = await args.getUser();

		if (!target) return config.render("ban_request.target_not_found", requesterVariables);

		const duration = args.getDuration();
		const reason = args.restString();

		return Request._execute({ target, requester, duration, reason, config });
	}

	/**
	 * Validates and submits a ban request.
	 *
	 * @param data The request input and guild context.
	 * @returns The rendered command response.
	 */
	private static async _execute(data: {
		target: User;
		requester: Member;
		duration: string | null;
		reason: string | null;
		config: GuildConfig;
	}): Promise<ResponseRenderResult> {
		const { target, requester, duration, reason, config } = data;
		const requesterVariables = createRequesterUserVariables(requester.user);
		const normalizedReason = reason?.trim() || null;

		const targetVariables = createTargetUserVariables(target);
		const variables = { ...requesterVariables, ...targetVariables };

		if (target.id === requester.id) return config.render("ban_request.self", variables);
		if (target.id === client.user.id) return config.render("ban_request.bot", variables);

		try {
			await client.fetchGuildBan(requester.guildId, target.id);
			return config.render("ban_request.already_banned", variables);
		} catch (error) {
			if (!isDiscordNotFoundError(error)) throw error;
		}

		const targetMember = await client
			.fetchGuildMember(requester.guildId, target.id)
			.catch(error => {
				if (isDiscordNotFoundError(error)) return null;

				throw error;
			});

		if (
			targetMember &&
			targetMember.roles.some(roleId =>
				config.data.ban_requests.immune_roles.includes(roleId)
			)
		)
			return config.render("ban_request.immune", variables);

		if (targetMember && !hasRoleHierarchy(requester, targetMember))
			return config.render("ban_request.hierarchy", variables);

		if (normalizedReason && normalizedReason.length > 1_024)
			return config.render("ban_request.reason_too_long", variables);

		if (config.data.ban_requests.enforce_submission_reason && !normalizedReason)
			return config.render("ban_request.reason_required", variables);

		let durationMs: number | null = null;

		if (duration !== null && !PermanentExpirationRegex.test(duration.trim())) {
			durationMs = parseDuration(duration);

			if (durationMs === null || durationMs <= 0)
				return config.render("ban_request.invalid_expiration", variables);
		}

		const expiresAt = durationMs === null ? null : new Date(Date.now() + durationMs);

		if (expiresAt && !Number.isFinite(expiresAt.getTime()))
			return config.render("ban_request.invalid_expiration", variables);

		const result = await BanRequestManager.createRequest({
			config,
			expiresAt,
			target,
			targetMember,
			requester: requester.user,
			guildId: requester.guildId,
			reason: normalizedReason
		});

		if (result.status === "limit")
			return config.render("ban_request.limit_reached", {
				...variables,
				open_limit: config.limit("pending_ban_requests")
			});

		if (result.status === "existing")
			return config.render("ban_request.already_pending", {
				...variables,
				...createBanRequestVariables(result.request)
			});

		if (result.status === "failed")
			return config.render("ban_request.failed", {
				...variables,
				ban_request_id: result.requestId
			});

		return config.render("ban_request.submitted", {
			...variables,
			...createBanRequestVariables(result.request)
		});
	}
}
