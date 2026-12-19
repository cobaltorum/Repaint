import { defineResponses } from "../responses/Define.js";
import { CARD_FLAGS, card, text } from "./Cards.js";
import { TargetMemberVariableDefinitions } from "../responses/Variables.js";

/**
 * The variable describing what happened to screened or raid members.
 */
const JoinActionVariableDefinitions = {
	join_action: {
		type: "string",
		description: "What happened to the member or members: None, Add Roles, Kick, or Ban.",
		example: "Kick"
	}
} as const;

/**
 * Variables describing a raid.
 */
const RaidVariableDefinitions = {
	...JoinActionVariableDefinitions,
	raid_join_count: {
		type: "number",
		description: "How many members joined in the burst that started raid mode.",
		example: 12
	},
	raid_window_seconds: {
		type: "number",
		description: "How far back joins were counted, in seconds.",
		example: 10
	},
	raid_ends_timestamp: {
		type: "number",
		description: "When raid mode ends, as a Unix timestamp in seconds.",
		example: 1_767_225_600
	},
	raid_is_lockdown: {
		type: "boolean",
		description: "Whether raid mode also started a lockdown.",
		example: true
	}
} as const;

/**
 * Configurable logs sent by join screening and raid detection.
 */
export const JoinProtectionResponseDefinitions = defineResponses({
	"logging.join_screened": {
		label: "Join Screened Log",
		type: "normal",
		variables: {
			...TargetMemberVariableDefinitions,
			...JoinActionVariableDefinitions,
			screening_reason: {
				type: "string",
				description: "Why the member failed screening.",
				example: "The account is younger than the minimum age."
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Member Screened\n**Member:** ${target_mention} (`${target_id}`)\n**Reason:** ${screening_reason}\n**Action:** ${join_action}"
						)
					],
					0xe67e22
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"logging.raid_detected": {
		label: "Raid Detected Log",
		type: "normal",
		variables: RaidVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Raid Detected\n**${raid_join_count}** members joined within ${raid_window_seconds} seconds. Raid mode lasts until <t:${raid_ends_timestamp}:f>.{{#if raid_is_lockdown}} The server is in lockdown until then.{{/if}}\n**Action:** ${join_action}"
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"logging.raid_ended": {
		label: "Raid Ended Log",
		type: "normal",
		variables: {
			...RaidVariableDefinitions,
			raid_member_count: {
				type: "number",
				description:
					"How many members got the raid action, including the burst that started raid mode.",
				example: 15
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"### Raid Mode Ended\nRaid mode has ended. **${raid_member_count}** {{#if raid_member_count == 1}}member{{else}}members{{/if}} joined during the raid."
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
