import { defineResponses } from "../responses/Define.js";
import { CARD_FLAGS, card, text } from "./Cards.js";

/**
 * Variables describing a channel adaptive slowmode manages and its slowmode now.
 */
const SlowmodeVariableDefinitions = {
	channel_id: {
		type: "string",
		description: "The channel's ID.",
		example: "234567890123456789"
	},
	channel_mention: {
		type: "string",
		description: "A mention for the channel.",
		example: "<#234567890123456789>"
	},
	channel_name: {
		type: "string",
		description: "The channel's name.",
		example: "general"
	},
	slowmode_seconds: {
		type: "number",
		description: "The channel's slowmode now, in seconds.",
		example: 10
	},
	slowmode: {
		type: "string",
		description: "The channel's slowmode now, written out, such as 10 seconds, or off.",
		example: "10 seconds"
	},
	original_seconds: {
		type: "number",
		description: "The slowmode before Repaint raised it, in seconds. 0 when it was off.",
		example: 0
	},
	original_slowmode: {
		type: "string",
		description: "The slowmode before Repaint raised it, written out, or off.",
		example: "off"
	}
} as const;

/**
 * Variables describing one change Repaint made to a channel's slowmode.
 */
const SlowmodeChangeVariableDefinitions = {
	...SlowmodeVariableDefinitions,
	group_name: {
		type: "string",
		description: "The adaptive slowmode group the channel is in.",
		example: "Chat channels"
	},
	previous_seconds: {
		type: "number",
		description: "The slowmode before this change, in seconds.",
		example: 5
	},
	previous_slowmode: {
		type: "string",
		description: "The slowmode before this change, written out, or off.",
		example: "5 seconds"
	},
	slowmode_mode: {
		type: "string",
		description:
			"How the group decides: Automatic compares the channel to its normal pace, Thresholds uses the server's rules.",
		example: "Automatic"
	}
} as const;

/**
 * Variables describing why Repaint raised a channel's slowmode.
 */
const SlowmodeRaiseVariableDefinitions = {
	...SlowmodeChangeVariableDefinitions,
	message_count: {
		type: "number",
		description: "How many messages were sent within the window.",
		example: 48
	},
	author_count: {
		type: "number",
		description:
			"How many different people sent the messages, looking at up to the latest 32.",
		example: 12
	},
	window_seconds: {
		type: "number",
		description: "How far back messages were counted, in seconds.",
		example: 10
	},
	normal_pace: {
		type: "number",
		description:
			"About how many messages the channel normally gets in 10 seconds, or null for groups using thresholds.",
		example: 6,
		nullable: true
	}
} as const;

/**
 * Configurable notices adaptive slowmode posts in the channels it changes.
 */
export const AdaptiveSlowmodeResponseDefinitions = defineResponses({
	"adaptive_slowmode.raised": {
		label: "Adaptive Slowmode Raised Notice",
		type: "normal",
		variables: SlowmodeRaiseVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"This channel is busy, so slowmode is on for **${slowmode}** while things calm down."
						)
					],
					0xfee75c
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"adaptive_slowmode.restored": {
		label: "Adaptive Slowmode Restored Notice",
		type: "normal",
		variables: SlowmodeChangeVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"Things have calmed down, so {{#if original_seconds}}slowmode is back to **${original_slowmode}**{{else}}slowmode is off again{{/if}}."
						)
					],
					0x57f287
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
