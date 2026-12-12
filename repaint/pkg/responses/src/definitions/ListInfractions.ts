import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, text, usage } from "./Cards.js";
import {
	ExecutorMemberVariableDefinitions,
	InfractionListVariableDefinitions,
	TargetMemberVariableDefinitions
} from "../responses/Variables.js";

/**
 * Configurable responses used by the list-infractions command.
 */
export const ListInfractionsResponseDefinitions = defineResponses({
	"list_infractions.target_not_found": {
		label: "List Infractions Target Not Found",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card([text("**Invalid Argument**\nThat user could not be found.")], 0xed4245)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"list_infractions.moderator_not_found": {
		label: "List Infractions Moderator Not Found",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("**Invalid Argument**\nThat moderator could not be found.")],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"list_infractions.invalid_action": {
		label: "List Infractions Invalid Action",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			infraction_list_invalid_filter: {
				type: "string",
				description: "The invalid action filter supplied to the command.",
				example: "warning"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\n`${infraction_list_invalid_filter}` is not a valid infraction action."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"list_infractions.invalid_source": {
		label: "List Infractions Invalid Source",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			infraction_list_invalid_filter: {
				type: "string",
				description: "The invalid source filter supplied to the command.",
				example: "staff"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\n`${infraction_list_invalid_filter}` is not a valid infraction source."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"list_infractions.pagination_denied": {
		label: "List Infractions Pagination Denied",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nOnly the member who opened this list can use its controls."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"list_infractions.empty": {
		label: "List Infractions Empty",
		type: "normal",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
			...InfractionListVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"No infractions were found for {{#if target_id == executor_id}}you{{else}}${target_mention}{{/if}}."
						)
					],
					0x23272a
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"list_infractions.result": {
		label: "List Infractions Result",
		type: "normal",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
			...InfractionListVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card([
					text(
						"# {{#if target_id == executor_id}}Your Infractions{{else}}Infractions for @${target_username}{{/if}}\n" +
							"-# User ID: `${target_id}`"
					),
					divider,
					{
						$each: "infraction_list_entries",
						$as: "entry",
						$template: text(
							"**{{#if executor_is_moderator}}${entry.title}{{else}}${entry.action} #${entry.id}{{/if}}**\n${entry.value}"
						)
					}
				])
			],
			allowed_mentions: { parse: [] }
		}
	}
});
