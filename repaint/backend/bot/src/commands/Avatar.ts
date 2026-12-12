import {
	RESTPostAPIApplicationCommandsJSONBody,
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType
} from "@discordjs/core";
import { ResponseRenderResult, createTargetUserVariables } from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member, User } from "@repaint/discord-core";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";

export default class Avatar extends Command {
	public constructor() {
		super({
			name: "avatar",
			examples: ["", "@member"],
			defaultAliases: ["av"],
			description: "Show a user's global and server avatars."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			description: this.description,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			options: [
				{
					name: "target",
					description: "The user to display. Defaults to you.",
					type: ApplicationCommandOptionType.User
				}
			]
		};
	}

	public async executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const target = interaction.options.getUser("target") ?? interaction.user;
		const member =
			target.id === interaction.user.id
				? interaction.member
				: interaction.options.getMember("target");

		return this._execute({ target, member, guildId: interaction.guildId, config });
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const target = args.finished ? message.author : await args.getUser();
		if (!target) return config.render("avatar.target_not_found", {});

		return this._execute({
			target,
			member: target.id === message.author.id ? message.member : null,
			guildId: message.guildId,
			config
		});
	}

	/**
	 * Resolves the server avatar and renders Eris's avatar layout.
	 *
	 * @param data The data to render the avatar layout with.
	 * @returns The rendered avatar layout.
	 */
	private async _execute(data: {
		target: User;
		member: Member | null;
		guildId: string;
		config: GuildConfig;
	}): Promise<ResponseRenderResult> {
		const member =
			data.member ??
			(await this.client.fetchGuildMember(data.guildId, data.target.id).catch(() => null));

		const globalAvatar = new URL(data.target.displayAvatarURL());

		globalAvatar.searchParams.set("size", "4096");

		const serverAvatar = member ? new URL(member.displayAvatarURL()) : null;

		serverAvatar?.searchParams.set("size", "4096");

		return data.config.render("avatar.done", {
			...createTargetUserVariables(data.target),
			target_global_avatar_url: globalAvatar.toString(),
			target_member_avatar_url: serverAvatar?.toString() ?? null
		});
	}
}
