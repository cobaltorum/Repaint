import type {
	APIApplicationCommand,
	APIApplicationCommandOption,
	APIApplicationCommandOptionChoice,
	APIApplicationCommandPermission,
	APIGuildApplicationCommandPermissions,
	ChannelType
} from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";
import { PermissionsBitField } from "../bitfields/index.js";
import type {
	ApplicationCommand,
	ApplicationCommandOption,
	ApplicationCommandOptionChoice,
	ApplicationCommandPermission,
	GuildApplicationCommandPermissions
} from "./Structures.js";

/**
 * Transforms a registered Discord application command.
 *
 * @param data The raw application command.
 * @returns The normalized application command.
 */
export function transformApplicationCommand(data: APIApplicationCommand): ApplicationCommand {
	const createdTimestamp = DiscordSnowflake.timestampFrom(data.id);

	return {
		id: data.id,
		applicationId: data.application_id,
		guildId: data.guild_id ?? null,
		type: data.type,
		name: data.name,
		nameLocalizations: data.name_localizations ?? null,
		nameLocalized: data.name_localized ?? null,
		description: data.description,
		descriptionLocalizations: data.description_localizations ?? null,
		descriptionLocalized: data.description_localized ?? null,
		options: (data.options ?? []).map(transformApplicationCommandOption),
		defaultMemberPermissions:
			data.default_member_permissions === null ||
			data.default_member_permissions === undefined
				? null
				: new PermissionsBitField(BigInt(data.default_member_permissions)),
		defaultPermission: data.default_permission ?? null,
		dmPermission: data.dm_permission ?? null,
		nsfw: data.nsfw ?? false,
		integrationTypes: data.integration_types ?? [],
		contexts: data.contexts ?? [],
		handler: data.handler ?? null,
		version: data.version,
		createdTimestamp,
		createdAt: new Date(createdTimestamp)
	};
}

/**
 * Transforms an application-command option into a uniform recursive shape.
 *
 * @param data The raw application-command option.
 * @returns The normalized option.
 */
export function transformApplicationCommandOption(
	data: APIApplicationCommandOption
): ApplicationCommandOption {
	return {
		type: data.type,
		name: data.name,
		nameLocalizations: data.name_localizations ?? null,
		description: data.description,
		descriptionLocalizations: data.description_localizations ?? null,
		required: "required" in data ? (data.required ?? false) : false,
		choices:
			"choices" in data
				? (data.choices ?? []).map(transformApplicationCommandOptionChoice)
				: [],
		options:
			"options" in data ? (data.options ?? []).map(transformApplicationCommandOption) : [],
		channelTypes:
			"channel_types" in data ? ([...(data.channel_types ?? [])] as ChannelType[]) : [],
		minValue: "min_value" in data ? (data.min_value ?? null) : null,
		maxValue: "max_value" in data ? (data.max_value ?? null) : null,
		minLength: "min_length" in data ? (data.min_length ?? null) : null,
		maxLength: "max_length" in data ? (data.max_length ?? null) : null,
		autocomplete: "autocomplete" in data ? (data.autocomplete ?? false) : false
	};
}

/**
 * Transforms one predefined application-command option value.
 *
 * @param data The raw option choice.
 * @returns The normalized option choice.
 */
export function transformApplicationCommandOptionChoice(
	data: APIApplicationCommandOptionChoice
): ApplicationCommandOptionChoice {
	return {
		name: data.name,
		nameLocalizations: data.name_localizations ?? null,
		value: data.value
	};
}

/**
 * Transforms one application-command permission overwrite.
 *
 * @param data The raw command permission.
 * @returns The normalized command permission.
 */
export function transformApplicationCommandPermission(
	data: APIApplicationCommandPermission
): ApplicationCommandPermission {
	return {
		id: data.id,
		type: data.type,
		permission: data.permission
	};
}

/**
 * Transforms guild permission configuration for an application command.
 *
 * @param data The raw guild command permissions.
 * @returns The normalized guild command permissions.
 */
export function transformGuildApplicationCommandPermissions(
	data: APIGuildApplicationCommandPermissions
): GuildApplicationCommandPermissions {
	return {
		id: data.id,
		applicationId: data.application_id,
		guildId: data.guild_id,
		permissions: data.permissions.map(transformApplicationCommandPermission)
	};
}
