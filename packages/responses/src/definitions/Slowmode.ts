import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, text, usage } from "./Cards.js";

/**
 * Variables shared by slowmode inspection and modification responses.
 */
const SlowmodeVariables = {
	channel_id: {
		type: "string",
		description: "The channel whose slowmode is being inspected or changed.",
		example: "123456789012345678"
	},
	channel_mention: {
		type: "string",
		description: "A Discord mention for the selected channel.",
		example: "<#123456789012345678>"
	},
	duration: {
		type: "string",
		description: "The human-readable slowmode duration.",
		example: "10 seconds"
	}
} as const;

/**
 * Configurable responses used by the slowmode command.
 */
export const SlowmodeResponseDefinitions = defineResponses({
	"slowmode.invalid_channel": {
		label: "Slowmode Invalid Channel",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nThis command must be used in a text channel or a text channel must be specified."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},
	"slowmode.invalid_duration": {
		label: "Slowmode Invalid Duration",
		type: "error",
		variables: SlowmodeVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nProvide a valid time, such as `10s`, `5m`, `+5s`, or `-5s`. Use `0` to turn slowmode off. The maximum is 6 hours."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},
	"slowmode.permission_denied": {
		label: "Slowmode Permission Denied",
		type: "error",
		variables: SlowmodeVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou need the Manage Channels permission in ${channel_mention} to use this command."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},
	"slowmode.bot_permission_denied": {
		label: "Slowmode Bot Permission Denied",
		type: "error",
		variables: SlowmodeVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nI need the Manage Channels permission in ${channel_mention} to update slowmode."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},
	"slowmode.update_failed": {
		label: "Slowmode Update Failed",
		type: "error",
		variables: SlowmodeVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\nThe slowmode in ${channel_mention} couldn't be updated. Please check my permissions and try again."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},
	"slowmode.unchanged": {
		label: "Slowmode Unchanged",
		type: "error",
		variables: SlowmodeVariables,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\nThe slowmode in ${channel_mention} is already set to **${duration}**."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},
	"slowmode.current": {
		label: "Slowmode Current",
		type: "normal",
		variables: SlowmodeVariables,
		default: {
			content: "The current slowmode in ${channel_mention} is set to **${duration}**.",
			allowed_mentions: { parse: [] }
		}
	},
	"slowmode.done": {
		label: "Slowmode Done",
		type: "normal",
		variables: SlowmodeVariables,
		default: {
			content: "Slowmode in ${channel_mention} has been set to `${duration}`.",
			allowed_mentions: { parse: [] }
		}
	},
	"slowmode.disabled": {
		label: "Slowmode Disabled",
		type: "normal",
		variables: SlowmodeVariables,
		default: {
			content: "Slowmode in ${channel_mention} has been turned off.",
			allowed_mentions: { parse: [] }
		}
	}
});
