import { ComponentType } from "@discordjs/core";

import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, text, usage } from "./Cards.js";
import {
	EvidenceAddedVariableDefinitions,
	EvidenceDeletedVariableDefinitions,
	ExecutorMemberVariableDefinitions,
	InfractionEvidenceVariableDefinitions,
	InfractionVariableDefinitions,
	TargetMemberVariableDefinitions
} from "../responses/Variables.js";

/**
 * Variables available before an infraction record has been resolved.
 */
const InfractionIDVariableDefinitions = {
	infraction_id: InfractionVariableDefinitions.infraction_id
} as const;

/**
 * Variables describing evidence just added to an infraction, and all of its evidence.
 */
const AddedVariables = {
	...ExecutorMemberVariableDefinitions,
	...TargetMemberVariableDefinitions,
	...InfractionVariableDefinitions,
	...InfractionEvidenceVariableDefinitions,
	...EvidenceAddedVariableDefinitions
} as const;

/**
 * Variables describing evidence just deleted from one infraction, and the evidence it has left.
 */
const DeletedVariables = {
	...ExecutorMemberVariableDefinitions,
	...TargetMemberVariableDefinitions,
	...InfractionVariableDefinitions,
	...InfractionEvidenceVariableDefinitions,
	...EvidenceDeletedVariableDefinitions
} as const;

/** Links to the infraction's log messages, when it was logged. */
const LogURLVariableDefinitions = {
	infraction_log_url: {
		type: "string",
		description: "A link to the infraction's original log message.",
		example: "https://discord.com/channels/1/2/3",
		nullable: true
	},
	infraction_log_urls: {
		type: "collection",
		description:
			"The infraction's log message in each channel it was sent to, the first one first. Loop over them with `$each`.",
		items: {
			url: {
				type: "string",
				description: "A link to the log message.",
				example: "https://discord.com/channels/1/2/3"
			},
			channel_id: {
				type: "string",
				description: "The ID of the channel it's in.",
				example: "2"
			}
		},
		example: [
			{ url: "https://discord.com/channels/1/2/3", channel_id: "2" },
			{ url: "https://discord.com/channels/1/4/5", channel_id: "4" }
		]
	}
} as const;

/** Variables describing one file that couldn't be saved as evidence. */
const FailedFileVariableDefinitions = {
	name: {
		type: "string",
		description: "The file's name.",
		example: "screenshot.png"
	},
	is_too_big: {
		type: "boolean",
		description: "Whether it was too big for the server, or for one command.",
		example: true
	},
	is_unavailable: {
		type: "boolean",
		description: "Whether it couldn't be downloaded from Discord.",
		example: false
	}
} as const;

/**
 * Builds a red error embed.
 *
 * @param name The field name.
 * @param value The field value.
 */
function error(name: string, value: string) {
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
	} as const;
}

/**
 * Configurable responses used by the evidence command and by evidence given to punishments.
 */
export const EvidenceResponseDefinitions = defineResponses({
	"evidence.id_required": {
		label: "Evidence Infraction ID Required",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: error(
			"Missing Argument",
			"You haven't issued any infractions here yet. Provide an infraction ID."
		)
	},

	"evidence.not_found": {
		label: "Evidence Infraction Not Found",
		type: "error",
		variables: { ...ExecutorMemberVariableDefinitions, ...InfractionIDVariableDefinitions },
		default: error("Invalid Argument", "Infraction `${infraction_id}` could not be found.")
	},

	"evidence.items_required": {
		label: "Evidence Required",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			infraction_id: { ...InfractionVariableDefinitions.infraction_id, nullable: true }
		},
		default: error(
			"Missing Argument",
			"You must provide evidence{{#if infraction_id}} for infraction #${infraction_id}{{/if}}: links, text or files."
		)
	},

	"evidence.too_many": {
		label: "Evidence Too Many Items",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			evidence_limit: {
				type: "number",
				description: "The most pieces of evidence one command can add.",
				example: 25
			}
		},
		default: error(
			"Invalid Argument",
			"You can add at most ${evidence_limit} pieces of evidence at once."
		)
	},

	"evidence.item_too_long": {
		label: "Evidence Item Too Long",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			evidence_link_limit: {
				type: "number",
				description: "The most characters a link can have.",
				example: 2_048
			},
			evidence_text_limit: {
				type: "number",
				description: "The most characters a piece of text evidence can have.",
				example: 1_000
			}
		},
		default: error(
			"Invalid Argument",
			"Links can't exceed ${evidence_link_limit} characters, and text evidence can't exceed ${evidence_text_limit}."
		)
	},

	"evidence.attachments_refused": {
		label: "Evidence Attachments Refused",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: error(
			"Invalid Argument",
			"Files can't be saved as evidence here. Upload them somewhere else and link them, or ask an admin to turn on media evidence in the dashboard."
		)
	},

	"evidence.files_conflict": {
		label: "Evidence Files Conflict",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: error("Invalid Argument", "Use either `--files` or `--no-files`, not both.")
	},

	"evidence.files_failed": {
		label: "Evidence Files Not Saved",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...InfractionIDVariableDefinitions,
			file_limit_mb: {
				type: "number",
				description: "The biggest file that can be saved here, in megabytes.",
				example: 20
			},
			failed_files: {
				type: "collection",
				description: "The files that couldn't be saved. Loop over them with `$each`.",
				items: FailedFileVariableDefinitions,
				example: [{ name: "screenshot.png", is_too_big: true, is_unavailable: false }]
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Files Not Saved**\nThese files aren't in the evidence for infraction `#${infraction_id}`:"
						),
						{
							type: ComponentType.TextDisplay,
							content: {
								$each: "failed_files",
								$as: "file",
								$template:
									"- ${file.name}: {{#if file.is_too_big}}bigger than ${file_limit_mb} MB, or over 100 MB together{{else}}{{#if file.is_unavailable}}couldn't be downloaded{{else}}couldn't be posted in the evidence channel{{/if}}{{/if}}",
								$separator: "\n"
							}
						}
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"evidence.stored": {
		label: "Evidence Channel Message",
		type: "normal",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
			...InfractionVariableDefinitions,
			file_count: {
				type: "number",
				description: "How many files the message holds.",
				example: 2
			}
		},
		default: {
			content: "Evidence stored for infraction `#${infraction_id}`, issued by ${executor_mention} (`${executor_id}`) against ${target_mention} (`${target_id}`).",
			allowed_mentions: { parse: [] }
		}
	},

	"evidence.added": {
		label: "Evidence Added",
		type: "normal",
		variables: AddedVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"Added ${evidence_added_count} {{#if evidence_added_count == 1}}piece{{else}}pieces{{/if}} of evidence to ${infraction_action|lower} infraction `#${infraction_id}`."
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"evidence.ids_required": {
		label: "Evidence IDs Required",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: error("Missing Argument", "You must provide the IDs of the evidence to delete.")
	},

	"evidence.delete_forbidden": {
		label: "Evidence Delete Forbidden",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: error("Missing Permission", "You aren't allowed to delete evidence here.")
	},

	"evidence.delete_not_found": {
		label: "Evidence Delete Not Found",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: error("Invalid Argument", "None of that evidence could be found.")
	},

	"evidence.deleted": {
		label: "Evidence Deleted",
		type: "normal",
		variables: {
			...ExecutorMemberVariableDefinitions,
			evidence_deleted_count: EvidenceDeletedVariableDefinitions.evidence_deleted_count
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"Deleted ${evidence_deleted_count} {{#if evidence_deleted_count == 1}}piece{{else}}pieces{{/if}} of evidence."
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"logging.evidence_added": {
		label: "Log Evidence Added",
		type: "normal",
		variables: { ...AddedVariables, ...LogURLVariableDefinitions },
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Evidence Added - ${infraction_action} #${infraction_id}\n-# <t:${current_unix_timestamp}:f>\n**Added By:** ${executor_mention} (`${executor_id}`)\n**Target:** ${target_mention} (`${target_id}`)" +
								"{{#if infraction_log_url}}\n[Jump to the infraction log](${infraction_log_url}){{/if}}"
						),
						divider,
						text(
							"**Evidence{{#if evidence_added_more}} (+${evidence_added_more} more){{/if}}**"
						),
						{
							type: ComponentType.TextDisplay,
							content: {
								$each: "evidence_added",
								$as: "evidence",
								$template:
									"`ID: ${evidence.id}` ${evidence.content|truncate:300}",
								$separator: "\n"
							}
						}
					],
					0x5865f2
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"logging.evidence_deleted": {
		label: "Log Evidence Deleted",
		type: "normal",
		variables: {
			...DeletedVariables,
			...LogURLVariableDefinitions,
			evidence_message_deleted: {
				type: "boolean",
				description:
					"Whether the evidence went because its message in the evidence channel was deleted. Discord doesn't say who did that, so the executor is Repaint.",
				example: false
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Evidence Deleted - ${infraction_action} #${infraction_id}\n-# <t:${current_unix_timestamp}:f>\n{{#if evidence_message_deleted}}**Cause:** Its message in the evidence channel was deleted{{else}}**Deleted By:** ${executor_mention} (`${executor_id}`){{/if}}\n**Target:** ${target_mention} (`${target_id}`)" +
								"{{#if infraction_log_url}}\n[Jump to the infraction log](${infraction_log_url}){{/if}}"
						),
						divider,
						text(
							"**Evidence{{#if evidence_deleted_more}} (+${evidence_deleted_more} more){{/if}}**"
						),
						{
							type: ComponentType.TextDisplay,
							content: {
								$each: "evidence_deleted",
								$as: "evidence",
								$template:
									"`ID: ${evidence.id}` ${evidence.content|truncate:300}",
								$separator: "\n"
							}
						}
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
