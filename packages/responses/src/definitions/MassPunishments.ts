import { ComponentType } from "@discordjs/core";
import { defineResponses } from "../responses/Define.js";
import { ExecutorMemberVariableDefinitions } from "../responses/variables/Members.js";
import { createResponseVariableExample } from "../responses/variables/Utils.js";
import { card, CARD_FLAGS, divider, text, usage } from "./Cards.js";

/** Variables describing one person a mass punishment worked on. */
const PunishedVariables = {
	id: {
		type: "string",
		description: "The person's Discord ID.",
		example: "100000000000000002"
	},
	mention: {
		type: "string",
		description: "A mention of the person.",
		example: "<@100000000000000002>"
	},
	infraction_id: {
		type: "number",
		description: "The ID of the infraction they got.",
		example: 128
	},
	reason: {
		type: "string",
		description: "The reason given for them.",
		example: "Advertising",
		nullable: true
	},
	expires_timestamp: {
		type: "number",
		description: "The Unix timestamp when it ends, or null when it doesn't.",
		example: 1_800_000_000,
		nullable: true
	}
} as const;

/** Variables describing one person a mass punishment didn't work on. */
const FailedVariables = {
	id: PunishedVariables.id,
	mention: PunishedVariables.mention,
	problem: {
		type: "string",
		description:
			"Why it didn't work: `target_not_found`, `self`, `bot`, `immune`, `admin`, `hierarchy`, `bot_hierarchy`, `bot_permission`, `already_banned`, `not_banned`, `not_muted`, `reason_required`, `reason_too_long`, `expiration_required`, `invalid_expiration`, or `failed`.",
		example: "immune"
	}
} as const;

/** What the default message says about each problem. */
const PROBLEMS: Readonly<Record<string, string>> = {
	target_not_found: "couldn't be found",
	self: "that's you",
	bot: "that's me",
	immune: "has a role that's immune to this",
	admin: "is an administrator, and Discord doesn't let bots mute them",
	hierarchy: "their highest role is equal to or above yours",
	bot_hierarchy: "their highest role is equal to or above mine",
	bot_permission: "I don't have the permission this takes",
	already_banned: "is already banned",
	not_banned: "isn't banned",
	not_muted: "isn't muted",
	reason_required: "needs a reason",
	reason_too_long: "the reason is longer than 1,024 characters",
	expiration_required: "needs a length, such as `1h`",
	invalid_expiration: "the length isn't valid",
	failed: "Discord refused, or something went wrong"
};

/** Configurable responses used by the mass punishment commands. */
export const MassPunishmentResponseDefinitions = defineResponses({
	"mass_punishment.targets_required": {
		label: "Mass Punishment Targets Required",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Missing Argument**\nList who this is for, with one line for each reason. Start each line with mentions or user IDs."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mass_punishment.invalid_line": {
		label: "Mass Punishment Invalid Line",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			line_number: {
				type: "number",
				description: "Which line of the list couldn't be read, from 1.",
				example: 2
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nLine ${line_number} doesn't start with a mention or a user ID, so nothing was done. Keep each reason on one line."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mass_punishment.too_many": {
		label: "Mass Punishment Too Many Targets",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			target_count: {
				type: "number",
				description: "How many people were listed.",
				example: 14
			},
			target_limit: {
				type: "number",
				description: "The most people one command takes.",
				example: 10
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nYou listed ${target_count} people, and the limit is ${target_limit} at once. Nothing was done."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"mass_punishment.done": {
		label: "Mass Punishment Done",
		type: "normal",
		variables: {
			...ExecutorMemberVariableDefinitions,
			mass_action: {
				type: "string",
				description: "What was done: Warn, Mute, Kick, Ban, Unmute, or Unban.",
				example: "Warn"
			},
			mass_action_done: {
				type: "string",
				description: "The action in the past tense, such as Warned or Banned.",
				example: "Warned"
			},
			target_count: {
				type: "number",
				description: "How many people were listed.",
				example: 2
			},
			punished_count: {
				type: "number",
				description: "How many people it worked on.",
				example: 1
			},
			failed_count: {
				type: "number",
				description: "How many people it didn't work on.",
				example: 1
			},
			punished_users: {
				type: "collection",
				description: "The people it worked on. Loop over them with `$each`.",
				items: PunishedVariables,
				example: [createResponseVariableExample(PunishedVariables)]
			},
			failed_users: {
				type: "collection",
				description:
					"The people it didn't work on, and why. Loop over them with `$each`.",
				items: FailedVariables,
				example: [createResponseVariableExample(FailedVariables)]
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### ${mass_action_done} ${punished_count} of ${target_count} {{#if target_count == 1}}person{{else}}people{{/if}}"
						),
						{ $if: "punished_count", $then: divider },
						{
							$if: "punished_count",
							$then: {
								type: ComponentType.TextDisplay,
								content: {
									$each: "punished_users",
									$as: "user",
									$template:
										"- ${user.mention} (`${user.id}`) • Infraction `#${user.infraction_id}`",
									$separator: "\n"
								}
							}
						},
						{ $if: "failed_count", $then: divider },
						{
							$if: "failed_count",
							$then: text("**Couldn't ${mass_action|lower}**")
						},
						{
							$if: "failed_count",
							$then: {
								type: ComponentType.TextDisplay,
								content: {
									$each: "failed_users",
									$as: "user",
									$template: `- \${user.mention} (\`\${user.id}\`): ${Object.entries(
										PROBLEMS
									)
										.map(
											([problem, reason]) =>
												`{{#if user.problem == "${problem}"}}${reason}{{/if}}`
										)
										.join("")}`,
									$separator: "\n"
								}
							}
						}
					],
					{ $if: "punished_count", $then: 0x57f287, $else: 0xed4245 }
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
