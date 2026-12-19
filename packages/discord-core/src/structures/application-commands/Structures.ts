import type {
	ApplicationCommandOptionType,
	ApplicationCommandPermissionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	ChannelType,
	EntryPointCommandHandlerType,
	InteractionContextType,
	Snowflake
} from "@discordjs/core";
import type { LocalizationMap } from "../applications/index.js";
import type { PermissionsBitField } from "../bitfields/index.js";

/**
 * One predefined value accepted by an application-command option.
 */
export type ApplicationCommandOptionChoice = {
	/**
	 * The choice name.
	 */
	name: string;

	/**
	 * Localized choice names.
	 */
	nameLocalizations: LocalizationMap | null;

	/**
	 * The value delivered to the application.
	 */
	value: string | number;
};

/**
 * An option accepted by a chat-input application command.
 */
export type ApplicationCommandOption = {
	/**
	 * The option type.
	 */
	type: ApplicationCommandOptionType;

	/**
	 * The option name.
	 */
	name: string;

	/**
	 * Localized option names.
	 */
	nameLocalizations: LocalizationMap | null;

	/**
	 * The option description.
	 */
	description: string;

	/**
	 * Localized option descriptions.
	 */
	descriptionLocalizations: LocalizationMap | null;

	/**
	 * Whether the user must provide this option.
	 */
	required: boolean;

	/**
	 * Predefined values accepted by this option.
	 */
	choices: ApplicationCommandOptionChoice[];

	/**
	 * Child options for a subcommand or subcommand group.
	 */
	options: ApplicationCommandOption[];

	/**
	 * Channel types accepted by a channel option.
	 */
	channelTypes: ChannelType[];

	/**
	 * The minimum numeric value.
	 */
	minValue: number | null;

	/**
	 * The maximum numeric value.
	 */
	maxValue: number | null;

	/**
	 * The minimum string length.
	 */
	minLength: number | null;

	/**
	 * The maximum string length.
	 */
	maxLength: number | null;

	/**
	 * Whether Discord sends autocomplete interactions for the option.
	 */
	autocomplete: boolean;
};

/**
 * An application command registered with Discord.
 */
export type ApplicationCommand = {
	/**
	 * The command ID.
	 */
	id: Snowflake;

	/**
	 * The application that owns the command.
	 */
	applicationId: Snowflake;

	/**
	 * The guild containing a guild-scoped command.
	 */
	guildId: Snowflake | null;

	/**
	 * The command type.
	 */
	type: ApplicationCommandType;

	/**
	 * The command name.
	 */
	name: string;

	/**
	 * Localized command names.
	 */
	nameLocalizations: LocalizationMap | null;

	/**
	 * The localized name selected by Discord.
	 */
	nameLocalized: string | null;

	/**
	 * The command description.
	 */
	description: string;

	/**
	 * Localized command descriptions.
	 */
	descriptionLocalizations: LocalizationMap | null;

	/**
	 * The localized description selected by Discord.
	 */
	descriptionLocalized: string | null;

	/**
	 * Options accepted by the command.
	 */
	options: ApplicationCommandOption[];

	/**
	 * Default permissions required to use the command.
	 */
	defaultMemberPermissions: PermissionsBitField | null;

	/**
	 * Whether the command is enabled by default.
	 */
	defaultPermission: boolean | null;

	/**
	 * Whether the command is available in direct messages.
	 */
	dmPermission: boolean | null;

	/**
	 * Whether the command is age restricted.
	 */
	nsfw: boolean;

	/**
	 * Installation contexts supported by the command.
	 */
	integrationTypes: ApplicationIntegrationType[];

	/**
	 * Interaction contexts in which the command may be used.
	 */
	contexts: InteractionContextType[];

	/**
	 * The entry-point command handler.
	 */
	handler: EntryPointCommandHandlerType | null;

	/**
	 * The command version ID.
	 */
	version: Snowflake;

	/**
	 * The timestamp encoded in the command ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the command ID.
	 */
	createdAt: Date;
};

/**
 * One permission overwrite for an application command.
 */
export type ApplicationCommandPermission = {
	/**
	 * The role, user, or channel targeted by the permission.
	 */
	id: Snowflake;

	/**
	 * The target type.
	 */
	type: ApplicationCommandPermissionType;

	/**
	 * Whether the target may use the command.
	 */
	permission: boolean;
};

/**
 * Guild permission overwrites for one application command.
 */
export type GuildApplicationCommandPermissions = {
	/**
	 * The command ID.
	 */
	id: Snowflake;

	/**
	 * The application that owns the command.
	 */
	applicationId: Snowflake;

	/**
	 * The guild containing the permission configuration.
	 */
	guildId: Snowflake;

	/**
	 * The command's permission overwrites.
	 */
	permissions: ApplicationCommandPermission[];
};
