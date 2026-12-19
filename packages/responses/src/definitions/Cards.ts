import type { ResponseTemplateValue } from "../responses/Types.js";

import { ButtonStyle, ComponentType, MessageFlags } from "@discordjs/core";

/**
 * Building blocks for the default messages that show records, such as report reviews and
 * infraction lists. They use Discord's newer layout: one card holding a heading, details,
 * dividers between sections, and the message's buttons.
 */

/** The message flag that turns on the newer layout. Content and embeds can't be used with it. */
export const CARD_FLAGS = MessageFlags.IsComponentsV2;

/**
 * A block of Markdown text.
 *
 * @param content The text, which may use variables and `{{#if}}` blocks.
 * @returns The text component.
 */
export function text(content: string) {
	return { type: ComponentType.TextDisplay, content } as const;
}

/**
 * A card's heading with an image beside it, the way an embed shows its author's icon. Without the
 * image, the heading stands alone.
 *
 * @param content The heading's text.
 * @param image The variable holding the image's URL, which may be null.
 * @returns The heading, beside the image when there is one.
 */
export function heading(content: string, image: string) {
	return {
		$if: image,
		$then: {
			type: ComponentType.Section,
			components: [text(content)],
			accessory: { type: ComponentType.Thumbnail, media: { url: `\${${image}}` } }
		},
		$else: text(content)
	} as const;
}

/**
 * The heading of a message sent to a member, under the server's name and beside its icon.
 *
 * @param title The heading.
 * @returns The heading.
 */
export function serverHeading(title: string) {
	return heading(`{{#if guild_name}}-# \${guild_name}\n{{/if}}### ${title}`, "guild_icon_url");
}

/** A thin line between two sections of a card. */
export const divider = { type: ComponentType.Separator, divider: true, spacing: 1 } as const;

/**
 * How to use the command, under an error about how it was used. It only shows while a command
 * runs, in the way it was run: with the prefix or as a slash command.
 */
export const usage = [
	{ $if: "command_usage", $then: divider },
	{
		$if: "command_usage",
		$then: text(
			"**Usage**\n```\n${command_usage}\n```\n-# <> = required, [] = optional • `${command_help}` for more"
		)
	}
] as const;

/**
 * Wraps a card's parts in a container.
 *
 * @param components The card's text, dividers, and button rows.
 * @param accent The colour of the card's left edge, like an embed's colour, or a conditional
 * choosing one. Neutral cards leave it out.
 * @returns The container component.
 */
export function card(components: readonly ResponseTemplateValue[], accent?: ResponseTemplateValue) {
	return accent === undefined
		? ({ type: ComponentType.Container, components } as const)
		: ({ type: ComponentType.Container, accent_color: accent, components } as const);
}

/**
 * A button that runs one of Repaint's built-in actions.
 *
 * @param style The button colour.
 * @param label What the button says.
 * @param action The built-in action it runs.
 * @param target The ID the action works on, usually a variable.
 * @returns The button component.
 */
export function actionButton(style: ButtonStyle, label: string, action: string, target: string) {
	return { type: ComponentType.Button, style, label, $action: action, $target: target } as const;
}

/**
 * A row of buttons or a dropdown.
 *
 * @param components The row's buttons, or its one dropdown.
 * @returns The action row.
 */
export function row(components: readonly ResponseTemplateValue[]) {
	return { type: ComponentType.ActionRow, components } as const;
}
