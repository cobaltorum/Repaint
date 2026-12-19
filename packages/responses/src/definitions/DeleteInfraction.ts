import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, serverHeading, text, usage } from "./Cards.js";
import {
	ExecutorMemberVariableDefinitions,
	InfractionVariableDefinitions,
	TargetMemberVariableDefinitions
} from "../responses/Variables.js";

/**
 * Variables available before an infraction record has been resolved.
 */
const InfractionIDVariableDefinitions = {
	infraction_id: InfractionVariableDefinitions.infraction_id
};

/**
 * Variables describing an infraction deletion and optional punishment reversal.
 */
const CompleteDeletionVariables = {
	...ExecutorMemberVariableDefinitions,
	...TargetMemberVariableDefinitions,
	...InfractionVariableDefinitions,
	infraction_deletion_reason: {
		type: "string",
		description: "The reason supplied for deleting the infraction.",
		example: "Created by mistake.",
		nullable: true
	},
	infraction_punishment_undone: {
		type: "boolean",
		description: "Whether the associated Discord punishment was undone.",
		example: true
	}
} as const;

/**
 * Configurable responses used by the delete-infraction command.
 */
export const DeleteInfractionResponseDefinitions = defineResponses({
	"delete_infraction.id_required": {
		label: "Delete Infraction ID Required",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text("**Missing Argument**\nYou must provide an infraction ID."),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"delete_infraction.not_found": {
		label: "Delete Infraction Not Found",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...InfractionIDVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nInfraction `${infraction_id}` could not be found."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"delete_infraction.reason_too_long": {
		label: "Delete Infraction Reason Too Long",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...InfractionIDVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nAudit-log reasons cannot exceed 512 characters."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"delete_infraction.undo_member_left": {
		label: "Delete Infraction Undo Member Left",
		type: "error",
		variables: CompleteDeletionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\nThey've left the server, so their timeout can't be lifted now, and it may still apply if they rejoin. Try again once they're back, or delete the infraction without undoing it."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"delete_infraction.undo_replaced": {
		label: "Delete Infraction Undo Replaced",
		type: "error",
		variables: CompleteDeletionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\nThat punishment has been replaced by a newer infraction and cannot be safely undone."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"delete_infraction.done": {
		label: "Delete Infraction Done",
		type: "normal",
		variables: CompleteDeletionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"${infraction_action} with ID `#${infraction_id}` for ${target_mention} has been deleted{{#if infraction_punishment_undone}} and its punishment was successfully undone{{/if}}."
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"delete_infraction.user_notify": {
		label: "Delete Infraction User Notify",
		type: "normal",
		variables: CompleteDeletionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						serverHeading("${infraction_action} Infraction Removed"),
						divider,
						text(
							"{{#if infraction_deletion_reason}}**Moderator Reason:** ${infraction_deletion_reason}\n{{/if}}-# Infraction ID: ${infraction_id} • <t:${current_unix_timestamp}:f>"
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"logging.delete_infraction": {
		label: "Log Delete Infraction",
		type: "normal",
		variables: CompleteDeletionVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### ${infraction_action} Deleted - ID #${infraction_id}\n**Executor:** ${executor_mention} (`${executor_id}`)\n**Target:** ${target_mention} (`${target_id}`){{#if infraction_deletion_reason}}\n**Reason:** ${infraction_deletion_reason}{{/if}}{{#if infraction_punishment_undone}}\n**Punishment:** Undone{{/if}}\n-# <t:${current_unix_timestamp}:f>"
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
