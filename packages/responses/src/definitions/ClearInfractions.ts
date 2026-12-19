import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, serverHeading, text, usage } from "./Cards.js";
import {
	ExecutorMemberVariableDefinitions,
	TargetMemberVariableDefinitions
} from "../responses/Variables.js";
import { InfractionListEntryVariableDefinitions as ListEntry } from "../responses/variables/Infractions.js";
import { createResponseVariableExample } from "../responses/variables/Utils.js";

/**
 * Variables describing a clear before or after it runs.
 */
const ClearVariables = {
	...ExecutorMemberVariableDefinitions,
	...TargetMemberVariableDefinitions,
	clear_reason: {
		type: "string",
		description: "The reason supplied for clearing the infractions.",
		example: "Fresh start after a successful appeal.",
		nullable: true
	},
	clear_count: {
		type: "number",
		description:
			"How many infractions were cleared, or would be when the clear is confirmed.",
		example: 14
	},
	clear_requested_count: {
		type: "number",
		description:
			"How many infractions the moderator asked to clear, or null for all of them.",
		example: 10,
		nullable: true
	},
	clear_order: {
		type: "string",
		description:
			"Which end a requested count clears from: `latest` for the newest, `oldest` for the oldest.",
		example: "latest"
	},
	clear_undoes_punishment: {
		type: "boolean",
		description: "Whether the moderator asked to undo the member's latest active punishment.",
		example: true
	},
	clear_punishment_undone: {
		type: "boolean",
		description: "Whether the member's latest active punishment was undone.",
		example: true
	}
} as const;

/**
 * Variables describing one cleared infraction, as a `list-infractions` entry describes one, with
 * readable dates for text where Discord's timestamps wouldn't show.
 */
const ClearedInfractionVariables = {
	...ExecutorMemberVariableDefinitions,
	id: ListEntry.id,
	audit_log_id: ListEntry.audit_log_id,
	action: ListEntry.action,
	flag: ListEntry.flag,
	source: ListEntry.source,
	reason: ListEntry.reason,
	created_at: ListEntry.created_at,
	created_timestamp: ListEntry.created_timestamp,
	created_date: {
		type: "string",
		description:
			"When the infraction was recorded, written out, such as 2026-11-28 09:12 UTC.",
		example: "2026-11-28 09:12 UTC"
	},
	expires_at: ListEntry.expires_at,
	expires_timestamp: ListEntry.expires_timestamp,
	expires_date: {
		type: "string",
		description: "When the infraction expires, written out, or null when it doesn't.",
		example: "2026-12-05 09:12 UTC",
		nullable: true
	},
	is_permanent: ListEntry.is_permanent,
	duration_ms: ListEntry.duration_ms,
	duration: {
		type: "string",
		description:
			"How long the infraction lasts, such as 7 days, or null when it's permanent.",
		example: "7 days",
		nullable: true
	},
	is_quick: ListEntry.is_quick,
	is_native: ListEntry.is_native,
	is_automatic: ListEntry.is_automatic
} as const;

/**
 * Variables for the result of a confirmed clear, with every infraction it deleted.
 */
const ClearedVariables = {
	...ClearVariables,
	cleared_infractions: {
		type: "collection",
		description:
			"Every infraction the clear deleted, newest first. Loop over it with `$each` to list them.",
		items: ClearedInfractionVariables,
		example: [createResponseVariableExample(ClearedInfractionVariables)]
	}
} as const;

/**
 * Builds an error response with the standard error layout.
 *
 * @param name The field name.
 * @param value The field value.
 * @returns The response template.
 */
function errorTemplate(name: string, value: string) {
	return {
		flags: CARD_FLAGS,
		// A missing argument is a usage mistake, so it shows how to use the command.
		components: [
			card(
				[text(`**${name}**\n${value}`), ...(name === "Missing Argument" ? usage : [])],
				0xed4245
			)
		],
		allowed_mentions: { parse: [] }
	};
}

/**
 * Configurable responses used by the clear-infractions command.
 */
export const ClearInfractionsResponseDefinitions = defineResponses({
	"clear_infractions.target_required": {
		label: "Clear Infractions Target Required",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: errorTemplate("Missing Argument", "You must provide a user.")
	},

	"clear_infractions.target_not_found": {
		label: "Clear Infractions Target Not Found",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: errorTemplate("Invalid Argument", "That user could not be found.")
	},

	"clear_infractions.count_invalid": {
		label: "Clear Infractions Count Invalid",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: errorTemplate(
			"Invalid Argument",
			"The count must be a whole number from 1 to 1,000."
		)
	},

	"clear_infractions.order_conflict": {
		label: "Clear Infractions Order Conflict",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: errorTemplate(
			"Invalid Argument",
			"Use either `--latest` or `--oldest`, not both."
		)
	},

	"clear_infractions.reason_too_long": {
		label: "Clear Infractions Reason Too Long",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: errorTemplate(
			"Invalid Argument",
			"Audit-log reasons cannot exceed 512 characters."
		)
	},

	"clear_infractions.none_found": {
		label: "Clear Infractions None Found",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions
		},
		default: errorTemplate("Nothing to Clear", "${target_mention} has no infractions.")
	},

	"clear_infractions.not_allowed": {
		label: "Clear Infractions Not Allowed",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: errorTemplate(
			"Invalid Permissions",
			"Only the moderator who ran this command can confirm or cancel it."
		)
	},

	"clear_infractions.confirm": {
		label: "Clear Infractions Confirmation",
		type: "normal",
		variables: ClearVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"Clear **${clear_count}** {{#if clear_count == 1}}infraction{{else}}infractions{{/if}} from ${target_mention}?" +
								"{{#if clear_reason}}\n**Reason:** ${clear_reason}{{/if}}" +
								"{{#if clear_undoes_punishment}}\n**Punishment:** Their latest active mute or ban among these will be undone.{{/if}}" +
								"\n-# This can't be undone. It expires in a minute."
						)
					],
					0xfee75c
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"clear_infractions.expired": {
		label: "Clear Infractions Expired",
		type: "normal",
		variables: ClearVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"This confirmation expired, so nothing was cleared. Run the command again to clear ${target_mention}'s infractions."
						)
					],
					0x23272a
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"clear_infractions.cancelled": {
		label: "Clear Infractions Cancelled",
		type: "normal",
		variables: ClearVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card([text("Cancelled. Nothing was cleared from ${target_mention}.")], 0x23272a)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"clear_infractions.done": {
		label: "Clear Infractions Done",
		type: "normal",
		variables: ClearedVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"Cleared **${clear_count}** {{#if clear_count == 1}}infraction{{else}}infractions{{/if}} from ${target_mention}" +
								"{{#if clear_punishment_undone}} and undid their latest punishment.{{else}}.{{#if clear_undoes_punishment}} They had no active punishment to undo.{{/if}}{{/if}}"
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"clear_infractions.user_notify": {
		label: "Clear Infractions User Notify",
		type: "normal",
		variables: ClearedVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						serverHeading("Infractions Cleared"),
						divider,
						text(
							"{{#if clear_count == 1}}1 of your infractions was{{else}}${clear_count} of your infractions were{{/if}} removed.{{#if clear_reason}}\n**Moderator Reason:** ${clear_reason}{{/if}}\n-# <t:${current_unix_timestamp}:f>"
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"logging.clear_infractions": {
		label: "Log Clear Infractions",
		type: "normal",
		variables: ClearedVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Infractions Cleared\n**Executor:** ${executor_mention} (`${executor_id}`)\n**Target:** ${target_mention} (`${target_id}`){{#if clear_reason}}\n**Reason:** ${clear_reason}{{/if}}\n**Cleared:** ${clear_count}{{#if clear_punishment_undone}}, latest punishment undone{{/if}}\n-# <t:${current_unix_timestamp}:f>"
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"logging.clear_infractions_file": {
		label: "Log Clear Infractions File",
		type: "normal",
		format: "text",
		variables: ClearedVariables,
		default: {
			content: [
				"Infractions cleared from @${target_username}\nUser ID: ${target_id}\nCleared by @${executor_username} (${executor_id}){{#if clear_reason}}: ${clear_reason}{{/if}}\n",
				{
					$each: "cleared_infractions",
					$as: "entry",
					$template:
						"${entry.action} #${entry.id}, by @${entry.executor_username} (${entry.executor_id})\n{{#if entry.reason}}${entry.reason}{{else}}No reason provided.{{/if}} - ${entry.created_date}",
					$separator: "\n\n"
				}
			]
		}
	}
});
