import {
	ApplicationCommandType,
	ComponentType,
	InteractionType,
	type GatewayInteractionCreateDispatchData
} from "@discordjs/core";
import { DiscordSnowflake } from "@sapphire/snowflake";
import type Client from "../../Client.js";
import { transformEntitlement } from "../monetization/index.js";
import { PermissionsBitField } from "../bitfields/index.js";
import { transformMember } from "../guilds/Transformers.js";
import { transformMessageResolvedData } from "../messages/Transformers.js";
import { ChatInputInteractionOptionResolver } from "./CommandInteractionOptionResolver.js";
import { AutocompleteInteractionOptionResolver } from "./AutocompleteInteractionOptionResolver.js";
import { ContextMenuInteractionOptionResolver } from "./ContextMenuInteractionOptionResolver.js";
import { ModalInteractionOptionResolver } from "./ModalSubmitFields.js";
import type { ModalSubmitComponent } from "./ModalSubmitFields.js";
import type {
	ApplicationCommandInteraction,
	AutocompleteInteraction,
	BaseInteraction,
	Interaction,
	MessageComponentInteraction,
	ModalSubmitInteraction
} from "./Interactions.js";

/**
 * Converts a raw Discord interaction into its normalized concrete Client
 * structure.
 *
 * @param client The client that received the interaction.
 * @param data The raw interaction payload.
 * @returns A concrete interaction with resolver-backed options and fields.
 */
export function transformInteraction(
	client: Client,
	data: GatewayInteractionCreateDispatchData
): Interaction {
	const interaction = transformBaseInteraction(client, data);

	switch (data.type) {
		case InteractionType.ApplicationCommand:
			return transformApplicationCommand(client, data, interaction) as Interaction;
		case InteractionType.ApplicationCommandAutocomplete:
			return Object.assign(interaction, {
				commandId: data.data.id,
				commandName: data.data.name,
				commandType: ApplicationCommandType.ChatInput,
				commandGuildId: data.data.guild_id ?? null,
				options: new AutocompleteInteractionOptionResolver(data.data.options ?? [])
			}) as AutocompleteInteraction;
		case InteractionType.MessageComponent:
			return Object.assign(interaction, {
				customId: data.data.custom_id,
				componentType: data.data.component_type,
				values: "values" in data.data ? data.data.values : [],
				message: client.state.messages.upsert(data.message.id, {
					...data.message,
					guild_id: interaction.guildId
				})
			}) as Interaction;
		case InteractionType.ModalSubmit: {
			const resolved = transformMessageResolvedData(
				client,
				("resolved" in data.data ? data.data.resolved : undefined) ?? {},
				interaction.guildId
			);
			const components = (data.data.components ?? []).map(component =>
				transformModalSubmitComponent(component)
			);

			return Object.assign(interaction, {
				customId: data.data.custom_id,
				components,
				fields: new ModalInteractionOptionResolver(components, resolved),
				message: data.message
					? client.state.messages.upsert(data.message.id, {
							...data.message,
							guild_id: interaction.guildId
						})
					: null
			}) as ModalSubmitInteraction;
		}
		default:
			return interaction as Interaction;
	}
}

/**
 * Transforms a component submitted by a modal.
 *
 * @param value The raw submitted component.
 * @returns The normalized submitted component.
 */
function transformModalSubmitComponent(value: unknown): ModalSubmitComponent {
	if (!value || typeof value !== "object") {
		throw new TypeError("Modal submission contains an invalid component");
	}

	const component = value as Record<string, unknown>;
	const type = component.type;
	if (typeof type !== "number") {
		throw new TypeError("Modal submission component is missing its type");
	}

	return {
		type: type as ComponentType,
		customId: typeof component.custom_id === "string" ? component.custom_id : null,
		value:
			typeof component.value === "string" ||
			typeof component.value === "boolean" ||
			typeof component.value === "number"
				? component.value
				: null,
		values: Array.isArray(component.values)
			? component.values.filter((entry): entry is string => typeof entry === "string")
			: [],
		components: Array.isArray(component.components)
			? component.components.map(transformModalSubmitComponent)
			: component.component
				? [transformModalSubmitComponent(component.component)]
				: []
	};
}

/**
 * Shared interaction type guards reused by every transformed interaction.
 *
 * @remarks Keeping these methods outside the transformer avoids allocating a
 * new set of guard functions for each gateway interaction.
 */
const InteractionGuards = {
	/**
	 * @returns Whether the interaction has guild and member context.
	 */
	inGuild(this: BaseInteraction) {
		return this.guildId !== null && this.member !== null && this.user !== null;
	},

	/**
	 * @returns Whether the interaction has DM user context.
	 */
	inDM(this: BaseInteraction) {
		return this.guildId === null && this.member === null && this.user !== null;
	},

	/**
	 * @returns Whether this invokes an application command.
	 */
	isApplicationCommand(this: BaseInteraction) {
		return this.type === InteractionType.ApplicationCommand;
	},

	/**
	 * @returns Whether this invokes a chat-input command.
	 */
	isChatInputCommand(this: BaseInteraction) {
		return (
			this.type === InteractionType.ApplicationCommand &&
			(this as ApplicationCommandInteraction).commandType ===
				ApplicationCommandType.ChatInput
		);
	},

	/**
	 * @returns Whether this invokes a user context-menu command.
	 */
	isUserContextMenuCommand(this: BaseInteraction) {
		return (
			this.type === InteractionType.ApplicationCommand &&
			(this as ApplicationCommandInteraction).commandType === ApplicationCommandType.User
		);
	},

	/**
	 * @returns Whether this invokes a message context-menu command.
	 */
	isMessageContextMenuCommand(this: BaseInteraction) {
		return (
			this.type === InteractionType.ApplicationCommand &&
			(this as ApplicationCommandInteraction).commandType ===
				ApplicationCommandType.Message
		);
	},

	/**
	 * @returns Whether this invokes a primary entry-point command.
	 */
	isPrimaryEntryPointCommand(this: BaseInteraction) {
		return (
			this.type === InteractionType.ApplicationCommand &&
			(this as ApplicationCommandInteraction).commandType ===
				ApplicationCommandType.PrimaryEntryPoint
		);
	},

	/**
	 * @returns Whether this is an autocomplete interaction.
	 */
	isAutocomplete(this: BaseInteraction) {
		return this.type === InteractionType.ApplicationCommandAutocomplete;
	},

	/**
	 * @returns Whether this came from a message component.
	 */
	isMessageComponent(this: BaseInteraction) {
		return this.type === InteractionType.MessageComponent;
	},

	/**
	 * @returns Whether this came from a button.
	 */
	isButton(this: BaseInteraction) {
		return (
			this.type === InteractionType.MessageComponent &&
			(this as MessageComponentInteraction).componentType === ComponentType.Button
		);
	},

	/**
	 * @returns Whether this came from an overflow menu item.
	 */
	isMenuActionItem(this: BaseInteraction) {
		return (
			this.type === InteractionType.MessageComponent &&
			(this as MessageComponentInteraction).componentType === ComponentType.MenuActionItem
		);
	},

	/**
	 * @returns Whether this came from a string select menu.
	 */
	isStringSelectMenu(this: BaseInteraction) {
		return (
			this.type === InteractionType.MessageComponent &&
			(this as MessageComponentInteraction).componentType === ComponentType.StringSelect
		);
	},

	/**
	 * @returns Whether this came from a user select menu.
	 */
	isUserSelectMenu(this: BaseInteraction) {
		return (
			this.type === InteractionType.MessageComponent &&
			(this as MessageComponentInteraction).componentType === ComponentType.UserSelect
		);
	},

	/**
	 * @returns Whether this came from a role select menu.
	 */
	isRoleSelectMenu(this: BaseInteraction) {
		return (
			this.type === InteractionType.MessageComponent &&
			(this as MessageComponentInteraction).componentType === ComponentType.RoleSelect
		);
	},

	/**
	 * @returns Whether this came from a mentionable select menu.
	 */
	isMentionableSelectMenu(this: BaseInteraction) {
		return (
			this.type === InteractionType.MessageComponent &&
			(this as MessageComponentInteraction).componentType ===
				ComponentType.MentionableSelect
		);
	},

	/**
	 * @returns Whether this came from a channel select menu.
	 */
	isChannelSelectMenu(this: BaseInteraction) {
		return (
			this.type === InteractionType.MessageComponent &&
			(this as MessageComponentInteraction).componentType === ComponentType.ChannelSelect
		);
	},

	/**
	 * @returns Whether this came from any select menu.
	 */
	isAnySelectMenu(this: BaseInteraction) {
		return (
			this.isStringSelectMenu() ||
			this.isUserSelectMenu() ||
			this.isRoleSelectMenu() ||
			this.isMentionableSelectMenu() ||
			this.isChannelSelectMenu()
		);
	},

	/**
	 * @returns Whether this is a modal submission.
	 */
	isModalSubmit(this: BaseInteraction) {
		return this.type === InteractionType.ModalSubmit;
	}
} as Pick<
	BaseInteraction,
	| "inGuild"
	| "inDM"
	| "isApplicationCommand"
	| "isChatInputCommand"
	| "isUserContextMenuCommand"
	| "isMessageContextMenuCommand"
	| "isPrimaryEntryPointCommand"
	| "isAutocomplete"
	| "isMessageComponent"
	| "isButton"
	| "isMenuActionItem"
	| "isStringSelectMenu"
	| "isUserSelectMenu"
	| "isRoleSelectMenu"
	| "isMentionableSelectMenu"
	| "isChannelSelectMenu"
	| "isAnySelectMenu"
	| "isModalSubmit"
>;

/**
 * Transforms fields shared by every interaction variant.
 *
 * @param client The client that received the interaction.
 * @param data The raw interaction payload.
 * @returns The normalized base interaction.
 */
function transformBaseInteraction(
	client: Client,
	data: GatewayInteractionCreateDispatchData
): BaseInteraction {
	const guildId = ("guild_id" in data ? data.guild_id : undefined) ?? null;
	const channelId = ("channel_id" in data ? data.channel_id : undefined) ?? null;
	const rawMember = "member" in data ? data.member : undefined;
	const rawUser = rawMember?.user ?? ("user" in data ? data.user : undefined);
	const member =
		rawMember && guildId && rawMember.user
			? transformMember(client, {
					...rawMember,
					guild_id: guildId
				})
			: null;
	const user = member?.user ?? (rawUser ? client.state.users.upsert(rawUser.id, rawUser) : null);
	const createdTimestamp = DiscordSnowflake.timestampFrom(data.id);

	const interaction = {
		id: data.id,
		applicationId: data.application_id,
		type: data.type,
		token: data.token,
		version: data.version,
		guildId,
		channelId,
		user,
		member,
		appPermissions: new PermissionsBitField(BigInt(data.app_permissions ?? 0)),
		memberPermissions: rawMember
			? new PermissionsBitField(BigInt(rawMember.permissions))
			: null,
		locale: "locale" in data ? (data.locale ?? null) : null,
		guildLocale: "guild_locale" in data ? (data.guild_locale ?? null) : null,
		entitlements: (data.entitlements ?? []).map(transformEntitlement),
		authorizingIntegrationOwners: data.authorizing_integration_owners ?? {},
		context: data.context ?? null,
		attachmentSizeLimit: data.attachment_size_limit ?? null,
		deferred: false,
		replied: false,
		createdTimestamp,
		createdAt: new Date(createdTimestamp),
		...InteractionGuards
	};

	return interaction as BaseInteraction;
}

/**
 * Transforms fields shared by application-command interactions.
 *
 * @param client The client that received the interaction.
 * @param data The raw application-command interaction.
 * @param interaction The transformed base interaction.
 * @returns The normalized application-command interaction.
 */
function transformApplicationCommand(
	client: Client,
	data: Extract<
		GatewayInteractionCreateDispatchData,
		{ type: InteractionType.ApplicationCommand }
	>,
	interaction: BaseInteraction
): ApplicationCommandInteraction {
	const resolved = transformMessageResolvedData(
		client,
		("resolved" in data.data ? data.data.resolved : undefined) ?? {},
		interaction.guildId
	);
	const targetId = "target_id" in data.data ? (data.data.target_id ?? null) : null;
	const options =
		data.data.type === ApplicationCommandType.ChatInput
			? new ChatInputInteractionOptionResolver(data.data.options ?? [], resolved)
			: targetId
				? new ContextMenuInteractionOptionResolver(targetId, resolved)
				: undefined;
	return Object.assign(interaction, {
		commandId: data.data.id,
		commandName: data.data.name,
		commandType: data.data.type,
		commandGuildId: data.data.guild_id ?? null,
		targetId,
		resolved,
		options,
		targetUser: targetId ? (resolved.users.get(targetId) ?? null) : null,
		targetMessage: targetId ? (resolved.messages.get(targetId) ?? null) : null
	}) as ApplicationCommandInteraction;
}
