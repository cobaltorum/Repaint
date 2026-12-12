import { ComponentType } from "@discordjs/core";

import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, text } from "./Cards.js";

/**
 * Command help shown for built-in commands and guild punishment commands.
 */
export const HelpResponseDefinitions = defineResponses({
	"help.list": {
		label: "Help Command List",
		type: "normal",
		variables: {
			help_categories: {
				type: "collection",
				description:
					"Accessible commands grouped by category. Large categories span multiple fields.",
				items: {
					name: {
						type: "string",
						description: "The category name.",
						example: "Moderation"
					},
					commands: {
						type: "string",
						description: "Command names formatted as a comma-separated list.",
						example: "`warn`, `mute`, `kick`, `ban`"
					}
				},
				example: [{ name: "Moderation", commands: "`warn`, `mute`, `kick`, `ban`" }]
			},
			help_prefix: {
				type: "string",
				description: "The server's first message prefix, or the bot mention.",
				example: "!"
			},
			help_commands: {
				type: "collection",
				description: "All accessible commands, including custom commands.",
				items: {
					category: {
						type: "string",
						description: "The command's help category.",
						example: "Moderation"
					},
					name: {
						type: "string",
						description: "The canonical command name.",
						example: "warn"
					},
					description: {
						type: "string",
						description: "The command description.",
						example: "Warn a member."
					},
					aliases: {
						type: "string",
						description: "The effective message aliases, separated by commas.",
						example: "w"
					},
					custom: {
						type: "boolean",
						description: "Whether this is a custom punishment command.",
						example: false
					}
				},
				example: [
					{
						name: "warn",
						category: "Moderation",
						description: "Warn a member.",
						aliases: "w",
						custom: false
					}
				]
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Command List\nUse `/help command:<name>` or `${help_prefix}help <name>` for usage, aliases, and examples."
						),
						divider,
						{
							type: ComponentType.TextDisplay,
							content: {
								$each: "help_categories",
								$as: "category",
								$template: "**${category.name}**\n${category.commands}",
								$separator: "\n\n"
							}
						},
						text("-# Only commands available to you are shown.")
					],
					0x23272a
				)
			],
			allowed_mentions: { parse: [] }
		}
	},
	"help.command": {
		label: "Help Command Details",
		type: "normal",
		variables: {
			help_command: {
				type: "string",
				description: "The canonical command name.",
				example: "warn"
			},
			help_description: {
				type: "string",
				description: "The command description.",
				example: "Warn a member."
			},
			help_aliases: {
				type: "string",
				description: "The effective message aliases, separated by commas.",
				example: "w"
			},
			help_application_usage: {
				type: "string",
				description: "Application command usage, including subcommands.",
				example: "/warn <target> [reason]"
			},
			help_message_usage: {
				type: "string",
				description:
					"Message command usage with the server prefix and supported flags. Empty for slash-only commands.",
				example: "!warn <target> [reason]"
			},
			help_examples: {
				type: "string",
				description: "Example invocations using the supported command transports.",
				example: "!warn @member Please keep the chat on topic"
			},
			help_custom: {
				type: "boolean",
				description: "Whether this is a custom punishment command.",
				example: false
			},
			help_action: {
				type: "string",
				description: "The custom command's punishment action, or an empty string.",
				example: "Warn"
			},
			help_reason: {
				type: "string",
				description: "The complete fixed punishment reason, if configured.",
				example: "Spamming",
				nullable: true
			},
			help_duration: {
				type: "string",
				description: "The fixed punishment duration, if configured.",
				example: "10m",
				nullable: true
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### ${help_command}\n${help_description}{{#if help_custom}}\n\n**Action:** ${help_action}{{#if help_duration}}\n**Duration:** ${help_duration}{{/if}}{{#if help_reason}}\n**Reason:** ${help_reason}{{/if}}{{/if}}"
						),
						divider,
						text(
							"{{#if help_application_usage}}**Application Usage**\n```\n${help_application_usage}\n```\n{{/if}}{{#if help_message_usage}}**Message Usage**\n```\n${help_message_usage}\n```\n{{/if}}**Aliases:** {{#if help_aliases}}${help_aliases}{{else}}None{{/if}}\n**Examples**\n```\n${help_examples}\n```"
						),
						text("-# <> = required, [] = optional")
					],
					0x23272a
				)
			],
			allowed_mentions: { parse: [] }
		}
	},
	"help.not_found": {
		label: "Help Command Not Found",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nThat command could not be found or isn't available to you. Use /help to view available commands."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
