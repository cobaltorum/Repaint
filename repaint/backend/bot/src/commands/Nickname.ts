import { randomInt } from "node:crypto";
import {
	RESTPostAPIApplicationCommandsJSONBody,
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits
} from "@discordjs/core";
import {
	ResponseRenderResult,
	createExecutorMemberVariables,
	createTargetMemberVariables
} from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member } from "@repaint/discord-core";
import { captureError, truncate } from "@lib/Utils.js";
import { hasRoleHierarchy } from "@lib/Permissions.js";
import { client } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";

/**
 * The nickname subcommands, which double as the message command's first argument.
 */
const NICKNAME_ACTIONS = ["set", "censor", "clear"] as const;

/**
 * Discord's longest nickname.
 */
const MAX_NICKNAME_LENGTH = 32;

/**
 * The characters a censored nickname's code is drawn from.
 */
const NICKNAME_CODE_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/**
 * The length of a censored nickname's code.
 */
const NICKNAME_CODE_LENGTH = 8;

/**
 * A nickname subcommand.
 */
type NicknameAction = (typeof NICKNAME_ACTIONS)[number];

/**
 * Why Repaint cannot change a member's nickname.
 */
export type NicknameBlocker = "bot_hierarchy" | "bot_permission";

/**
 * Sets, censors, or clears a member's nickname.
 */
export default class Nickname extends Command {
	public constructor() {
		super({
			name: "nickname",
			category: "Moderation",
			defaultAliases: ["nick"],
			examples: ["set @member New Name", "censor @member", "clear @member"],
			description: "Set, censor, or clear a member's nickname."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		const memberOption = {
			name: "member",
			description: "The member whose nickname changes.",
			type: ApplicationCommandOptionType.User,
			required: true
		} as const;

		return {
			name: this.name,
			description: this.description,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ManageNicknames.toString(),
			options: [
				{
					name: "set",
					description: "Set a member's nickname.",
					type: ApplicationCommandOptionType.Subcommand,
					options: [
						memberOption,
						{
							name: "nickname",
							description: "The new nickname.",
							type: ApplicationCommandOptionType.String,
							required: true,
							max_length: MAX_NICKNAME_LENGTH
						}
					]
				},
				{
					name: "censor",
					description:
						"Replace a member's nickname with a neutral one, like User A1B2C3D4.",
					type: ApplicationCommandOptionType.Subcommand,
					options: [memberOption]
				},
				{
					name: "clear",
					description: "Remove a member's nickname.",
					type: ApplicationCommandOptionType.Subcommand,
					options: [memberOption]
				}
			]
		};
	}

	public executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		return Nickname._execute(
			interaction.options.getSubcommand() as NicknameAction,
			interaction.options.getMember("member"),
			interaction.options.getString("nickname"),
			interaction.member,
			config
		);
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const action = args.getString()?.toLowerCase();

		if (!NICKNAME_ACTIONS.includes(action as NicknameAction)) return null; // Unknown subcommands are ignored.

		const target = await args.getMember();

		return Nickname._execute(
			action as NicknameAction,
			target,
			action === "set" ? args.restString() : null,
			message.member!,
			config
		);
	}

	/**
	 * Creates a neutral nickname with a random code, such as "User A1B2C3D4".
	 *
	 * @returns The nickname.
	 */
	public static censoredNickname(): string {
		let code = "";

		for (let index = 0; index < NICKNAME_CODE_LENGTH; index++)
			code += NICKNAME_CODE_CHARACTERS[randomInt(NICKNAME_CODE_CHARACTERS.length)];

		return `User ${code}`;
	}

	/**
	 * Checks whether Repaint can change a member's nickname.
	 *
	 * @param target The member whose nickname would change.
	 * @returns Why Repaint cannot change it, or null when it can.
	 */
	public static async nicknameBlocker(target: Member): Promise<NicknameBlocker | null> {
		const botMember = await client.fetchGuildMember(target.guildId, client.user.id);

		if (!hasRoleHierarchy(botMember, target)) return "bot_hierarchy";
		if (!botMember.permissions.has(PermissionFlagsBits.ManageNicknames))
			return "bot_permission";

		return null;
	}

	/**
	 * Sets, censors, or clears the target's nickname after checking both members can change it.
	 *
	 * @param action Which change to make.
	 * @param target The member whose nickname changes, or null when none was found.
	 * @param input The nickname given to the set subcommand, or null.
	 * @param executor The moderator who ran the command.
	 * @param config The guild configuration.
	 * @returns The rendered command response.
	 */
	private static async _execute(
		action: NicknameAction,
		target: Member | null,
		input: string | null,
		executor: Member,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		if (!target)
			return config.render(
				"nickname.target_not_found",
				createExecutorMemberVariables(executor)
			);

		const variables = {
			...createExecutorMemberVariables(executor),
			...createTargetMemberVariables(target)
		};
		const requested = input?.trim() ?? "";

		if (action === "set") {
			if (!requested) return config.render("nickname.nickname_required", variables);
			if (requested.length > MAX_NICKNAME_LENGTH)
				return config.render("nickname.nickname_too_long", variables);
		}

		if (action === "clear" && !target.nickname)
			return config.render("nickname.no_nickname", variables);

		if (target.id !== executor.id && !hasRoleHierarchy(executor, target))
			return config.render("nickname.hierarchy", variables);

		const blocker = await Nickname.nicknameBlocker(target);
		if (blocker) return config.render(`nickname.${blocker}`, variables);

		const previousName = target.displayName;
		const nickname =
			action === "set"
				? requested
				: action === "censor"
					? Nickname.censoredNickname()
					: null;

		try {
			await client.editGuildMember(
				target.guildId,
				target.id,
				{ nick: nickname },
				{
					reason: truncate(
						`Nickname changed by @${executor.user.username} (${executor.id})`,
						512
					)
				}
			);
		} catch (error) {
			captureError(error, "Could not change a member's nickname.", {
				guild_id: target.guildId,
				target_id: target.id
			});
			return config.render("nickname.failed", variables);
		}

		if (nickname === null)
			return config.render("nickname.cleared", {
				...variables,
				previous_name: target.nickname ?? previousName
			});

		return config.render(action === "set" ? "nickname.set" : "nickname.censored", {
			...variables,
			previous_name: previousName,
			nickname
		});
	}
}
