import {
	RESTPostAPIApplicationCommandsJSONBody,
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	ChannelType,
	InteractionContextType,
	PermissionFlagsBits
} from "@discordjs/core";
import { ResponseRenderResult } from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member } from "@repaint/discord-core";
import { parseDuration } from "@repaint/utils";
import ms from "ms";
import { isHiddenChannel } from "@lib/Utils.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";

export default class Slowmode extends Command {
	public constructor() {
		super({
			name: "slowmode",
			examples: ["10s", "0 #general"],
			defaultAliases: ["sm"],
			description: "View or change a text channel's slowmode."
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			description: this.description,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ManageMessages.toString(),
			options: [
				{
					name: "time",
					description:
						"Duration such as 10s, +5s, or -5s. Use 0 to disable; omit to view.",
					type: ApplicationCommandOptionType.String,
					max_length: 64
				},
				{
					name: "channel",
					description: "The text channel. Defaults to this channel.",
					type: ApplicationCommandOptionType.Channel,
					channel_types: [ChannelType.GuildText]
				}
			]
		};
	}

	public executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		return this._execute({
			channelId: interaction.options.getChannel("channel")?.id ?? interaction.channelId,
			time: interaction.options.getString("time"),
			executor: interaction.member,
			config
		});
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		const time = args.getDuration(true);
		const hasChannel = !args.finished;
		const channel = hasChannel ? await args.getChannel() : null;

		if (hasChannel && !channel && time !== null)
			return config.render("slowmode.invalid_channel", {});

		if (channel && !args.finished) return config.render("slowmode.invalid_channel", {});

		return this._execute({
			channelId: channel?.id ?? message.channelId,
			time: time ?? (hasChannel && !channel ? "" : null),
			executor: message.member!,
			config
		});
	}

	/**
	 * Checks channel permissions, calculates the requested delay, and renders the result.
	 *
	 * @param data The data to render the slowmode layout with.
	 * @returns The rendered slowmode layout.
	 */
	private async _execute(data: {
		channelId: string | null;
		time: string | null;
		executor: Member;
		config: GuildConfig;
	}): Promise<ResponseRenderResult> {
		if (!data.channelId) return data.config.render("slowmode.invalid_channel", {});

		const channel = await this.client.fetchChannel(data.channelId).catch(() => null);

		if (!channel?.isGuildBased() || !channel.isTextBased())
			return data.config.render("slowmode.invalid_channel", {});

		const variables = {
			channel_id: channel.id,
			channel_mention: `<#${channel.id}>`,
			duration: channel.rateLimitPerUser
				? ms(Number(channel.rateLimitPerUser) * 1000, { long: true })
				: "0 seconds"
		};

		if (!channel.permissionsFor(data.executor).has(PermissionFlagsBits.ManageChannels))
			return data.config.render("slowmode.permission_denied", variables);

		if (data.time === null) return data.config.render("slowmode.current", variables);

		const operation = data.time[0];
		const parsed = parseDuration(
			operation === "+" || operation === "-" ? data.time.slice(1) : data.time
		);

		if (parsed === null || !Number.isFinite(parsed))
			return data.config.render("slowmode.invalid_duration", variables);

		const current = Number(channel.rateLimitPerUser);
		const seconds = Math.floor(parsed / 1000);
		let requestedSeconds = seconds;

		if (operation === "+") requestedSeconds = current + seconds;
		else if (operation === "-") requestedSeconds = current - seconds;

		const duration = Math.max(0, Math.min(21600, requestedSeconds));

		variables.duration = duration ? ms(duration * 1000, { long: true }) : "0 seconds";

		if (duration === current) return data.config.render("slowmode.unchanged", variables);

		const member = await this.client
			.fetchGuildMember(data.executor.guildId, this.client.user!.id)
			.catch(() => null);

		// Repaint can't edit a channel it can't view, whatever its placeholder overwrites say.
		if (
			!member ||
			isHiddenChannel(channel) ||
			!channel.permissionsFor(member).has(PermissionFlagsBits.ManageChannels)
		)
			return data.config.render("slowmode.bot_permission_denied", variables);

		const updated = await this.client
			.editChannel(
				channel.id,
				{ rate_limit_per_user: duration },
				{
					reason: `Slowmode set by @${data.executor.user.username} (${data.executor.id})`
				}
			)
			.catch(() => null);

		if (!updated) return data.config.render("slowmode.update_failed", variables);

		return data.config.render(duration ? "slowmode.done" : "slowmode.disabled", variables);
	}
}
