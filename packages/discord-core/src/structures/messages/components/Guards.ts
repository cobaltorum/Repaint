import { ButtonStyle, ComponentType, MenuActionItemStyle } from "@discordjs/core";

import type {
	ActionRowComponent,
	ButtonComponent,
	ChannelSelectMenuComponent,
	CollapsibleComponent,
	ContainerComponent,
	FileComponent,
	InteractiveButtonComponent,
	InteractiveMenuActionItemComponent,
	LinkButtonComponent,
	LinkMenuActionItemComponent,
	MediaGalleryComponent,
	MentionableSelectMenuComponent,
	MenuActionItemComponent,
	MessageComponent,
	OverflowMenuComponent,
	PremiumButtonComponent,
	RoleSelectMenuComponent,
	SectionComponent,
	SelectMenuComponent,
	SeparatorComponent,
	StringSelectMenuComponent,
	TextDisplayComponent,
	ThumbnailComponent,
	UserSelectMenuComponent
} from "./Components.js";

/**
 * Determines whether a component is an action row.
 *
 * @param component The component to inspect.
 * @returns Whether the component is an action row.
 */
export function isActionRowComponent(component: MessageComponent): component is ActionRowComponent {
	return component.type === ComponentType.ActionRow;
}

/**
 * Determines whether a component is any button variant.
 *
 * @param component The component to inspect.
 * @returns Whether the component is a button.
 */
export function isButtonComponent(component: MessageComponent): component is ButtonComponent {
	return component.type === ComponentType.Button;
}

/**
 * Determines whether a button sends an interaction.
 *
 * @param component The button to inspect.
 * @returns Whether the button has a custom interaction ID.
 */
export function isInteractiveButtonComponent(
	component: ButtonComponent
): component is InteractiveButtonComponent {
	return component.style < ButtonStyle.Link;
}

/**
 * Determines whether a button opens an external URL.
 *
 * @param component The button to inspect.
 * @returns Whether the button is a link button.
 */
export function isLinkButtonComponent(
	component: ButtonComponent
): component is LinkButtonComponent {
	return component.style === ButtonStyle.Link;
}

/**
 * Determines whether a button opens a premium SKU purchase flow.
 *
 * @param component The button to inspect.
 * @returns Whether the button is a premium button.
 */
export function isPremiumButtonComponent(
	component: ButtonComponent
): component is PremiumButtonComponent {
	return component.style === ButtonStyle.Premium;
}

/**
 * Determines whether a component is an overflow menu.
 *
 * @param component The component to inspect.
 * @returns Whether the component is an overflow menu.
 */
export function isOverflowMenuComponent(
	component: MessageComponent
): component is OverflowMenuComponent {
	return component.type === ComponentType.OverflowMenu;
}

/**
 * Determines whether a component is an item of an overflow menu.
 *
 * @param component The component to inspect.
 * @returns Whether the component is an overflow menu item.
 */
export function isMenuActionItemComponent(
	component: MessageComponent
): component is MenuActionItemComponent {
	return component.type === ComponentType.MenuActionItem;
}

/**
 * Determines whether an overflow menu item sends an interaction.
 *
 * @param component The item to inspect.
 * @returns Whether the item has a custom interaction ID.
 */
export function isInteractiveMenuActionItemComponent(
	component: MenuActionItemComponent
): component is InteractiveMenuActionItemComponent {
	return component.style !== MenuActionItemStyle.Link;
}

/**
 * Determines whether an overflow menu item opens an external URL.
 *
 * @param component The item to inspect.
 * @returns Whether the item is a link.
 */
export function isLinkMenuActionItemComponent(
	component: MenuActionItemComponent
): component is LinkMenuActionItemComponent {
	return component.style === MenuActionItemStyle.Link;
}

/**
 * Determines whether a component is any select menu variant.
 *
 * @param component The component to inspect.
 * @returns Whether the component is a select menu.
 */
export function isSelectMenuComponent(
	component: MessageComponent
): component is SelectMenuComponent {
	return (
		component.type === ComponentType.StringSelect ||
		component.type === ComponentType.UserSelect ||
		component.type === ComponentType.RoleSelect ||
		component.type === ComponentType.MentionableSelect ||
		component.type === ComponentType.ChannelSelect
	);
}

/**
 * Determines whether a select menu contains string options.
 *
 * @param component The select menu to inspect.
 * @returns Whether the select menu contains string options.
 */
export function isStringSelectMenuComponent(
	component: SelectMenuComponent
): component is StringSelectMenuComponent {
	return component.type === ComponentType.StringSelect;
}

/**
 * Determines whether a select menu resolves users.
 *
 * @param component The select menu to inspect.
 * @returns Whether the select menu resolves users.
 */
export function isUserSelectMenuComponent(
	component: SelectMenuComponent
): component is UserSelectMenuComponent {
	return component.type === ComponentType.UserSelect;
}

/**
 * Determines whether a select menu resolves roles.
 *
 * @param component The select menu to inspect.
 * @returns Whether the select menu resolves roles.
 */
export function isRoleSelectMenuComponent(
	component: SelectMenuComponent
): component is RoleSelectMenuComponent {
	return component.type === ComponentType.RoleSelect;
}

/**
 * Determines whether a select menu resolves users and roles.
 *
 * @param component The select menu to inspect.
 * @returns Whether the select menu resolves mentionable entities.
 */
export function isMentionableSelectMenuComponent(
	component: SelectMenuComponent
): component is MentionableSelectMenuComponent {
	return component.type === ComponentType.MentionableSelect;
}

/**
 * Determines whether a select menu resolves channels.
 *
 * @param component The select menu to inspect.
 * @returns Whether the select menu resolves channels.
 */
export function isChannelSelectMenuComponent(
	component: SelectMenuComponent
): component is ChannelSelectMenuComponent {
	return component.type === ComponentType.ChannelSelect;
}

/**
 * Determines whether a component is a Components v2 section.
 *
 * @param component The component to inspect.
 * @returns Whether the component is a section.
 */
export function isSectionComponent(component: MessageComponent): component is SectionComponent {
	return component.type === ComponentType.Section;
}

/**
 * Determines whether a component is a Markdown text display.
 *
 * @param component The component to inspect.
 * @returns Whether the component is a text display.
 */
export function isTextDisplayComponent(
	component: MessageComponent
): component is TextDisplayComponent {
	return component.type === ComponentType.TextDisplay;
}

/**
 * Determines whether a component is a section thumbnail.
 *
 * @param component The component to inspect.
 * @returns Whether the component is a thumbnail.
 */
export function isThumbnailComponent(component: MessageComponent): component is ThumbnailComponent {
	return component.type === ComponentType.Thumbnail;
}

/**
 * Determines whether a component is a media gallery.
 *
 * @param component The component to inspect.
 * @returns Whether the component is a media gallery.
 */
export function isMediaGalleryComponent(
	component: MessageComponent
): component is MediaGalleryComponent {
	return component.type === ComponentType.MediaGallery;
}

/**
 * Determines whether a component displays an attached file.
 *
 * @param component The component to inspect.
 * @returns Whether the component is a file component.
 */
export function isFileComponent(component: MessageComponent): component is FileComponent {
	return component.type === ComponentType.File;
}

/**
 * Determines whether a component is a visual separator.
 *
 * @param component The component to inspect.
 * @returns Whether the component is a separator.
 */
export function isSeparatorComponent(component: MessageComponent): component is SeparatorComponent {
	return component.type === ComponentType.Separator;
}

/**
 * Determines whether a component is a collapsible.
 *
 * @param component The component to inspect.
 * @returns Whether the component is a collapsible.
 */
export function isCollapsibleComponent(
	component: MessageComponent
): component is CollapsibleComponent {
	return component.type === ComponentType.Collapsible;
}

/**
 * Determines whether a component is a Components v2 container.
 *
 * @param component The component to inspect.
 * @returns Whether the component is a container.
 */
export function isContainerComponent(component: MessageComponent): component is ContainerComponent {
	return component.type === ComponentType.Container;
}
