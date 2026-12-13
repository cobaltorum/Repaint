import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, divider, serverHeading, text, usage } from "./Cards.js";
import {
	ExecutorMemberVariableDefinitions,
	InfractionVariableDefinitions,
	TargetMemberVariableDefinitions
} from "../responses/Variables.js";

/**
 * Variables available before an infraction record has been resolved. The ID is null when none
 * was given and the executor's last infraction will be used.
 */
const InfractionIDVariableDefinitions = {
	infraction_id: { ...InfractionVariableDefinitions.infraction_id, nullable: true }
} as const;

/**
 * Variables describing an attempted infraction expiration update.
 */
const ExpirationUpdateVariables = {
	...ExecutorMemberVariableDefinitions,
	...InfractionIDVariableDefinitions,
	infraction_expiration_input: {
		type: "string",
		description: "The expiration supplied to the command.",
		example: "7d"
	}
} as const;

/**
 * Variables describing a completed infraction-expiration update.
 */
const CompleteExpirationUpdateVariables = {
	...ExecutorMemberVariableDefinitions,
	...TargetMemberVariableDefinitions,
	...InfractionVariableDefinitions,
	infraction_previous_expires_at: {
		type: "string",
		description: "The ISO expiration stored before the update.",
		example: "2026-10-30T20:00:00.000Z",
		nullable: true
	},
	infraction_previous_expires_timestamp: {
		type: "number",
		description: "The previous expiration as a Unix timestamp in seconds.",
		example: 1_793_390_400,
		nullable: true
	},
	infraction_previous_expires_in: {
		type: "string",
		description: "A Discord relative timestamp for the previous expiration.",
		example: "<t:1793390400:R>",
		nullable: true
	},
	infraction_update_reason: {
		type: "string",
		description: "The audit-log reason supplied for the expiration update.",
		example: "Appeal accepted.",
		nullable: true
	}
} as const;

/**
 * Configurable responses used by the update-infraction-expiration command.
 */
export const UpdateInfractionExpirationResponseDefinitions = defineResponses({
	"update_infraction_expiration.id_required": {
		label: "Update Infraction Expiration ID Required",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Missing Argument**\nYou haven't issued any infractions here yet. Provide an infraction ID."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"update_infraction_expiration.expiration_required": {
		label: "Update Infraction Expiration Expiration Required",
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
							"**Missing Argument**\nYou must provide a new expiration{{#if infraction_id}} for infraction #${infraction_id}{{/if}}."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"update_infraction_expiration.reason_too_long": {
		label: "Update Infraction Expiration Reason Too Long",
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

	"update_infraction_expiration.invalid_expiration": {
		label: "Update Infraction Expiration Invalid Expiration",
		type: "error",
		variables: ExpirationUpdateVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\n`${infraction_expiration_input}` is not a valid expiration."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"update_infraction_expiration.invalid_mute_expiration": {
		label: "Update Infraction Expiration Invalid Mute Expiration",
		type: "error",
		variables: ExpirationUpdateVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nMute expirations must be between 1 minute and 28 days."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"update_infraction_expiration.not_found": {
		label: "Update Infraction Expiration Not Found",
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

	"update_infraction_expiration.unsupported": {
		label: "Update Infraction Expiration Unsupported",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
			...InfractionVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\nThe expiration of a ${infraction_action|lower} infraction cannot be changed."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"update_infraction_expiration.target_unavailable": {
		label: "Update Infraction Expiration Target Unavailable",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
			...InfractionVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\n${target_mention} is no longer in the server, so their timeout cannot be updated."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"update_infraction_expiration.punishment_inactive": {
		label: "Update Infraction Expiration Punishment Inactive",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			...TargetMemberVariableDefinitions,
			...InfractionVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\nThat infraction no longer represents the target's active punishment."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"update_infraction_expiration.done": {
		label: "Update Infraction Expiration Done",
		type: "normal",
		variables: CompleteExpirationUpdateVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"{{#if infraction_expires_timestamp == null}}${infraction_action} infraction `#${infraction_id}` now has no expiration." +
								"{{else}}{{#if infraction_expires_timestamp == infraction_previous_expires_timestamp}}The expiration of ${infraction_action|lower} infraction `#${infraction_id}` is unchanged." +
								"{{else}}The expiration of ${infraction_action|lower} infraction `#${infraction_id}` was {{#if infraction_previous_expires_timestamp == null}}set{{else}}{{#if infraction_expires_timestamp < infraction_previous_expires_timestamp}}shortened{{else}}extended{{/if}}{{/if}} to <t:${infraction_expires_timestamp}> (${infraction_expires_in}).{{/if}}{{/if}}"
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"update_infraction_expiration.user_notify": {
		label: "Update Infraction Expiration User Notify",
		type: "normal",
		variables: CompleteExpirationUpdateVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						serverHeading(
							"${infraction_action} Expiration {{#if infraction_expires_timestamp == null}}Removed{{else}}{{#if infraction_previous_expires_timestamp == null}}Set{{else}}{{#if infraction_expires_timestamp == infraction_previous_expires_timestamp}}Unchanged{{else}}{{#if infraction_expires_timestamp < infraction_previous_expires_timestamp}}Shortened{{else}}Extended{{/if}}{{/if}}{{/if}}{{/if}}"
						),
						divider,
						text(
							"**New Expiration:** {{#if infraction_expires_timestamp}}<t:${infraction_expires_timestamp}> (${infraction_expires_in}){{else}}Never{{/if}}{{#if infraction_update_reason}}\n**Moderator Reason:** ${infraction_update_reason}{{/if}}\n-# Infraction ID: ${infraction_id} • <t:${current_unix_timestamp}:f>"
						)
					],
					0x5865f2
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"logging.update_infraction_expiration": {
		label: "Log Update Infraction Expiration",
		type: "normal",
		variables: CompleteExpirationUpdateVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### ${infraction_action} Updated - ID #${infraction_id}\n-# <t:${current_unix_timestamp}:f>\n**Executor:** ${executor_mention} (`${executor_id}`)\n**Target:** ${target_mention} (`${target_id}`){{#if infraction_update_reason}}\n**Reason:** ${infraction_update_reason}{{/if}}"
						),
						divider,
						text(
							"**Expiration (Before):** {{#if infraction_previous_expires_timestamp}}<t:${infraction_previous_expires_timestamp}> (${infraction_previous_expires_in}){{else}}Never{{/if}}\n**Expiration (After):** {{#if infraction_expires_timestamp}}<t:${infraction_expires_timestamp}> (${infraction_expires_in}){{else}}Never{{/if}}"
						)
					],
					0x5865f2
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
