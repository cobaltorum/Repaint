import type {
	ApplicationIntegrationType,
	ApplicationCommandType,
	ComponentType,
	InteractionContextType,
	InteractionType,
	Locale,
	Snowflake
} from "@discordjs/core";
import type { PermissionsBitField } from "../bitfields/index.js";
import type { Member } from "../guilds/index.js";
import type { User } from "../users/index.js";
import type { Message, MessageResolvedData } from "../messages/index.js";
import type { ChatInputInteractionOptionResolver } from "./CommandInteractionOptionResolver.js";
import type { AutocompleteInteractionOptionResolver } from "./AutocompleteInteractionOptionResolver.js";
import type { ContextMenuInteractionOptionResolver } from "./ContextMenuInteractionOptionResolver.js";
import type { ModalInteractionOptionResolver,ModalSubmitComponent } from "./ModalSubmitFields.js";

import type { Entitlement } from "../monetization/index.js";

/**
 * Entities resolved from application-command option IDs.
 */
export type InteractionResolvedData = MessageResolvedData;

/** The location context guaranteed by an interaction type. */
export type InteractionContext = "guild" | "dm" | "unknown";

/**
 * Guild-specific context available on an interaction.
 */
export type GuildInteractionContext = {
	/**
	 * The guild ID.
	 */
	guildId: Snowflake;

	/**
	 * The member who created the interaction.
	 */
	member: Member;

	/**
	 * The user who created the interaction.
	 */
	user: User;
};

/**
 * Direct-message context available on an interaction.
 */
export type DMInteractionContext = {
	/**
	 * DM interactions do not have a guild ID.
	 */
	guildId: null;

	/**
	 * DM interactions do not have a guild member.
	 */
	member: null;

	/**
	 * The user who created the interaction.
	 */
	user: User;
};

/**
 * Interaction context fields before application code establishes their
 * location.
 */
export type UnknownInteractionContext = {
	/** The guild ID, or `null` when the interaction was created in a DM. */
	guildId: Snowflake | null;

	/** The invoking guild member, or `null` for DM interactions. */
	member: Member | null;

	/** The invoking user when Discord includes one. */
	user: User | null;
};

/** Maps interaction context names to the fields they guarantee. */
export interface InteractionContextMap {
	/** Fields guaranteed for interactions received in a guild. */
	readonly guild: GuildInteractionContext;

	/** Fields guaranteed for interactions received in a direct message. */
	readonly dm: DMInteractionContext;

	/** Fields available before the interaction location is established. */
	readonly unknown: UnknownInteractionContext;
}

/** Resolves an interaction context name to its guaranteed fields. */
export type InteractionContextData<Context extends InteractionContext> =
	InteractionContextMap[Context];

/**
 * Fields and behavior shared by every interaction variant.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type BaseInteraction<Context extends InteractionContext = "unknown"> =
	InteractionContextData<Context> & InteractionGuards & BaseInteractionFields;

/** Context-independent fields shared by every interaction variant. */
interface BaseInteractionFields {
	/**
	 * The interaction ID.
	 */
	id: Snowflake;

	/**
	 * The ID of the application that owns the interaction.
	 */
	applicationId: Snowflake;

	/**
	 * The interaction type.
	 */
	type: InteractionType;

	/**
	 * The token used to respond to the interaction.
	 */
	token: string;

	/**
	 * The interaction payload version.
	 */
	version: 1;

	/**
	 * The channel ID when Discord includes one.
	 */
	channelId: Snowflake | null;

	/**
	 * The application's permissions in the interaction channel.
	 */
	appPermissions: PermissionsBitField;

	/**
	 * The invoking member's permissions in the interaction channel.
	 */
	memberPermissions: PermissionsBitField | null;

	/**
	 * The invoking user's selected locale.
	 */
	locale: Locale | null;

	/**
	 * The guild's preferred locale.
	 */
	guildLocale: Locale | null;

	/**
	 * Premium entitlements included with the interaction.
	 */
	entitlements: Entitlement[];

	/**
	 * Installation contexts that authorized the interaction.
	 */
	authorizingIntegrationOwners: Partial<Record<ApplicationIntegrationType, Snowflake>>;

	/**
	 * The context in which Discord created the interaction.
	 */
	context: InteractionContextType | null;

	/**
	 * The maximum attachment size for an interaction response.
	 */
	attachmentSizeLimit: number | null;

	/**
	 * Whether application code has deferred the initial response.
	 */
	deferred: boolean;

	/**
	 * Whether application code has sent the initial response.
	 */
	replied: boolean;

	/**
	 * The timestamp encoded in the interaction ID.
	 */
	createdTimestamp: number;

	/**
	 * The date encoded in the interaction ID.
	 */
	createdAt: Date;
}

/** Fields added by a concrete interaction variant. */
type InteractionVariantFields<Variant> = Omit<
	Variant,
	Exclude<keyof BaseInteraction, "type" | "user">
>;

/** Runtime predicates shared by every interaction variant. */
export interface InteractionGuards {
	/**
	 * @returns Whether the interaction has guild and member context.
	 */
	inGuild<Current extends BaseInteraction>(
		this: Current
	): this is Current & GuildInteractionContext;

	/**
	 * @returns Whether the interaction has DM user context.
	 */
	inDM<Current extends BaseInteraction>(this: Current): this is Current & DMInteractionContext;

	/**
	 * @returns Whether this is a chat-input command interaction.
	 */
	isChatInputCommand<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<ChatInputCommandInteraction>;

	/**
	 * @returns Whether this is a user context-menu interaction.
	 */
	isUserContextMenuCommand<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<UserContextMenuCommandInteraction>;

	/**
	 * @returns Whether this is a message context-menu interaction.
	 */
	isMessageContextMenuCommand<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<MessageContextMenuCommandInteraction>;

	/**
	 * @returns Whether this invokes a primary entry-point command.
	 */
	isPrimaryEntryPointCommand<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<PrimaryEntryPointCommandInteraction>;

	/**
	 * @returns Whether this is an autocomplete interaction.
	 */
	isAutocomplete<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<AutocompleteInteraction>;

	/**
	 * @returns Whether this interaction came from a button.
	 */
	isButton<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<ButtonInteraction>;

	/**
	 * @returns Whether this interaction came from an overflow menu item.
	 */
	isMenuActionItem<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<MenuActionItemInteraction>;

	/**
	 * @returns Whether this interaction came from a string select menu.
	 */
	isStringSelectMenu<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<StringSelectMenuInteraction>;

	/**
	 * @returns Whether this interaction came from a user select menu.
	 */
	isUserSelectMenu<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<UserSelectMenuInteraction>;

	/**
	 * @returns Whether this interaction came from a role select menu.
	 */
	isRoleSelectMenu<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<RoleSelectMenuInteraction>;

	/**
	 * @returns Whether this interaction came from a mentionable select menu.
	 */
	isMentionableSelectMenu<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<MentionableSelectMenuInteraction>;

	/**
	 * @returns Whether this interaction came from a channel select menu.
	 */
	isChannelSelectMenu<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<ChannelSelectMenuInteraction>;

	/**
	 * @returns Whether this is a modal submission.
	 */
	isModalSubmit<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<ModalSubmitInteraction>;

	/**
	 * @returns Whether this invokes an application command.
	 */
	isApplicationCommand<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<ApplicationCommandInteraction>;

	/**
	 * @returns Whether this interaction came from a message component.
	 */
	isMessageComponent<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<MessageComponentInteraction>;

	/**
	 * @returns Whether this interaction came from any select menu.
	 */
	isAnySelectMenu<Current extends BaseInteraction>(
		this: Current
	): this is Current & InteractionVariantFields<SelectMenuInteraction>;
}

/**
 * Fields shared by interactions that Discord attributes to a user.
 *
 * @remarks Discord supplies the user directly for DM interactions and through
 * the member payload for guild interactions.
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type UserInteraction<Context extends InteractionContext = "unknown"> =
	BaseInteraction<Context> & {
		/** The user who created the interaction. */
		user: User;
	};

/**
 * Fields shared by all application-command interaction variants.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type ApplicationCommandInteraction<Context extends InteractionContext = "unknown"> =
	UserInteraction<Context> & {
		/**
		 * The application-command interaction type.
		 */
		type: InteractionType.ApplicationCommand;

		/**
		 * The invoked command ID.
		 */
		commandId: Snowflake;

		/**
		 * The invoked command name.
		 */
		commandName: string;

		/**
		 * The invoked command type.
		 */
		commandType: ApplicationCommandType;

		/**
		 * The guild where the command is registered.
		 */
		commandGuildId: Snowflake | null;

		/**
		 * The context-menu target ID, if this command has one.
		 */
		targetId: Snowflake | null;

		/**
		 * Entities resolved from command option and target IDs.
		 */
		resolved: InteractionResolvedData;
	};

/**
 * An invoked slash command, with typed access to its supplied options.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type ChatInputCommandInteraction<Context extends InteractionContext = "unknown"> =
	ApplicationCommandInteraction<Context> & {
		/**
		 * The chat-input command type.
		 */
		commandType: ApplicationCommandType.ChatInput;

		/**
		 * Resolver for the command's options and resolved entities.
		 */
		options: ChatInputInteractionOptionResolver;
	};

/**
 * A user context-menu command and its resolved target user.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type UserContextMenuCommandInteraction<Context extends InteractionContext = "unknown"> =
	ApplicationCommandInteraction<Context> & {
		/**
		 * The user command type.
		 */
		commandType: ApplicationCommandType.User;

		/**
		 * The target user ID.
		 */
		targetId: Snowflake;

		/**
		 * The processed target user.
		 */
		targetUser: User | null;

		/**
		 * Resolver for the target user and guild member.
		 */
		options: ContextMenuInteractionOptionResolver;
	};

/**
 * A message context-menu command and its resolved target message.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type MessageContextMenuCommandInteraction<Context extends InteractionContext = "unknown"> =
	ApplicationCommandInteraction<Context> & {
		/**
		 * The message command type.
		 */
		commandType: ApplicationCommandType.Message;

		/**
		 * The target message ID.
		 */
		targetId: Snowflake;

		/**
		 * The target message payload.
		 */
		targetMessage: Message | null;

		/**
		 * Resolver for the target message.
		 */
		options: ContextMenuInteractionOptionResolver;
	};

/**
 * An interaction invoking an application's primary entry-point command.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type PrimaryEntryPointCommandInteraction<Context extends InteractionContext = "unknown"> =
	ApplicationCommandInteraction<Context> & {
		/**
		 * The primary entry-point command type.
		 */
		commandType: ApplicationCommandType.PrimaryEntryPoint;
	};

/**
 * An autocomplete request, including access to the focused option.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type AutocompleteInteraction<Context extends InteractionContext = "unknown"> =
	UserInteraction<Context> & {
		/**
		 * The autocomplete interaction type.
		 */
		type: InteractionType.ApplicationCommandAutocomplete;

		/**
		 * The command ID.
		 */
		commandId: Snowflake;

		/**
		 * The command name.
		 */
		commandName: string;

		/**
		 * The chat-input command type.
		 */
		commandType: ApplicationCommandType.ChatInput;

		/**
		 * The guild where the command is registered.
		 */
		commandGuildId: Snowflake | null;

		/**
		 * Resolver for subcommands and the focused option.
		 */
		options: AutocompleteInteractionOptionResolver;
	};

/**
 * Fields shared by button, overflow-menu, and select-menu interactions.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type MessageComponentInteraction<Context extends InteractionContext = "unknown"> =
	UserInteraction<Context> & {
		/**
		 * The message-component interaction type.
		 */
		type: InteractionType.MessageComponent;

		/**
		 * The component's developer-defined custom ID.
		 */
		customId: string;

		/**
		 * The component type.
		 */
		componentType: ComponentType;

		/**
		 * Values selected by the user, normalized to an empty array.
		 */
		values: string[];

		/**
		 * The message containing the component.
		 */
		message: Message;
	};

/**
 * An interaction created by pressing a button component.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type ButtonInteraction<Context extends InteractionContext = "unknown"> =
	MessageComponentInteraction<Context> & {
		/**
		 * The button component type.
		 */
		componentType: ComponentType.Button;

		/**
		 * Buttons do not submit selected values.
		 */
		values: [];
	};

/**
 * An interaction created by choosing an overflow menu item.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type MenuActionItemInteraction<Context extends InteractionContext = "unknown"> =
	MessageComponentInteraction<Context> & {
		/**
		 * The overflow menu item component type.
		 */
		componentType: ComponentType.MenuActionItem;

		/**
		 * Overflow menu items do not submit selected values.
		 */
		values: [];
	};

/**
 * An interaction created by a string select menu.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type StringSelectMenuInteraction<Context extends InteractionContext = "unknown"> =
	MessageComponentInteraction<Context> & {
		/**
		 * The string select component type.
		 */
		componentType: ComponentType.StringSelect;
	};

/**
 * An interaction created by a user select menu.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type UserSelectMenuInteraction<Context extends InteractionContext = "unknown"> =
	MessageComponentInteraction<Context> & {
		/**
		 * The user select component type.
		 */
		componentType: ComponentType.UserSelect;
	};

/**
 * An interaction created by a role select menu.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type RoleSelectMenuInteraction<Context extends InteractionContext = "unknown"> =
	MessageComponentInteraction<Context> & {
		/**
		 * The role select component type.
		 */
		componentType: ComponentType.RoleSelect;
	};

/**
 * An interaction created by a mentionable select menu.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type MentionableSelectMenuInteraction<Context extends InteractionContext = "unknown"> =
	MessageComponentInteraction<Context> & {
		/**
		 * The mentionable select component type.
		 */
		componentType: ComponentType.MentionableSelect;
	};

/**
 * An interaction created by a channel select menu.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type ChannelSelectMenuInteraction<Context extends InteractionContext = "unknown"> =
	MessageComponentInteraction<Context> & {
		/**
		 * The channel select component type.
		 */
		componentType: ComponentType.ChannelSelect;
	};

/**
 * Every select-menu interaction variant.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type SelectMenuInteraction<Context extends InteractionContext = "unknown"> =
	| StringSelectMenuInteraction<Context>
	| UserSelectMenuInteraction<Context>
	| RoleSelectMenuInteraction<Context>
	| MentionableSelectMenuInteraction<Context>
	| ChannelSelectMenuInteraction<Context>;

/**
 * A submitted modal with resolver-backed access to its fields.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type ModalSubmitInteraction<Context extends InteractionContext = "unknown"> =
	UserInteraction<Context> & {
		/**
		 * The modal-submit interaction type.
		 */
		type: InteractionType.ModalSubmit;

		/**
		 * The modal's developer-defined custom ID.
		 */
		customId: string;

		/**
		 * Components submitted with the modal.
		 */
		components: ModalSubmitComponent[];

		/**
		 * Resolver for submitted fields and resolved entities.
		 */
		fields: ModalInteractionOptionResolver;

		/**
		 * The message that opened the modal, when one exists.
		 */
		message: Message | null;
	};

/**
 * Every concrete user-originated interaction emitted by Client's gateway client.
 *
 * @typeParam Context The interaction location guaranteed to application code.
 */
export type Interaction<Context extends InteractionContext = "unknown"> =
	| ChatInputCommandInteraction<Context>
	| UserContextMenuCommandInteraction<Context>
	| MessageContextMenuCommandInteraction<Context>
	| PrimaryEntryPointCommandInteraction<Context>
	| AutocompleteInteraction<Context>
	| ButtonInteraction<Context>
	| MenuActionItemInteraction<Context>
	| SelectMenuInteraction<Context>
	| ModalSubmitInteraction<Context>;
