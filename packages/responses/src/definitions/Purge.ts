import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, text, usage } from "./Cards.js";
import { ExecutorMemberVariableDefinitions } from "../responses/variables/Members.js";

const PurgeVariableDefinitions = {
	...ExecutorMemberVariableDefinitions,
	channel_id: {
		type: "string",
		description: "The channel selected for the purge.",
		example: "123456789012345678"
	},
	channel_mention: {
		type: "string",
		description: "A mention of the selected channel.",
		example: "<#123456789012345678>"
	},
	user_id: {
		type: "string",
		description: "The selected author, or null when all authors are included.",
		example: "123456789012345679",
		nullable: true
	},
	user_mention: {
		type: "string",
		description: "A mention of the selected author, or null when no user filter is set.",
		example: "<@123456789012345679>",
		nullable: true
	},
	purge_requested: {
		type: "number",
		description: "The requested number of matching messages to delete, from 1 to 100.",
		example: 25
	},
	purge_scanned: {
		type: "number",
		description: "The number of matching messages found.",
		example: 100
	}
} as const;

export const PurgeResponseDefinitions = defineResponses({
	"purge.invalid_count": {
		label: "Purge Invalid Count",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nProvide a whole number from 1 to 100: `purge <count> [-u @user] [-c #channel]`."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"purge.punishment_invalid_count": {
		label: "Punishment Purge Invalid Count",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nProvide how many messages to purge, as a whole number from 1 to 100. In a message command, that's `-m 10`."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"purge.invalid_user": {
		label: "Purge Invalid User",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nProvide a user mention or ID for the user filter."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"purge.invalid_channel": {
		label: "Purge Invalid Channel",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nChoose a message channel or thread in this server."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"purge.invalid_arguments": {
		label: "Purge Invalid Arguments",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nUse `purge <count> [-u @user] [-c #channel]`. Only user and channel filters are supported."
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"purge.permission_denied": {
		label: "Purge Permission Denied",
		type: "error",
		variables: PurgeVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou do not have permission to delete messages in ${channel_mention}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"purge.bot_permission_denied": {
		label: "Purge Bot Permission Denied",
		type: "error",
		variables: PurgeVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nI do not have permission to delete messages in ${channel_mention}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"purge.busy": {
		label: "Purge Busy",
		type: "error",
		variables: PurgeVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\nA purge is already running in ${channel_mention}. Wait for it to finish."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"purge.history_failed": {
		label: "Purge History Failed",
		type: "error",
		variables: PurgeVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\nI couldn't read the message history in ${channel_mention}. No messages were deleted."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"purge.failed": {
		label: "Purge Failed",
		type: "error",
		variables: PurgeVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\nMessages in ${channel_mention} could not be deleted. Please check my permissions and try again."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"purge.no_matches": {
		label: "Purge No Matches",
		type: "normal",
		variables: PurgeVariableDefinitions,
		default: {
			content: "No messages{{#if user_mention}} from ${user_mention}{{/if}} to delete were found in ${channel_mention}. Only messages less than 14 days old can be deleted.",
			allowed_mentions: { parse: [] }
		}
	},

	"purge.from_confirm": {
		label: "Purge From Here Confirmation",
		type: "normal",
		variables: {
			...PurgeVariableDefinitions,
			purge_selected: {
				type: "number",
				description: "The number of messages that will be deleted.",
				example: 12
			},
			purge_is_full: {
				type: "boolean",
				description:
					"Whether that's as far as one purge goes, so newer messages may stay.",
				example: false
			},
			message_url: {
				type: "string",
				description: "The link to the message the purge starts from.",
				example: "https://discord.com/channels/123456789012345678/123456789012345678/123456789012345679"
			}
		},
		default: {
			content: "Delete **${purge_selected}** {{#if purge_selected == 1}}message{{else}}messages{{/if}}{{#if user_mention}} from ${user_mention}{{/if}} in ${channel_mention}? That's [this message](<${message_url}>) and everything {{#if user_mention}}they{{else}}anyone{{/if}} sent after it.{{#if purge_is_full}} One purge only goes this far, so newer messages may stay.{{/if}}",
			allowed_mentions: { parse: [] }
		}
	},

	"purge.done": {
		label: "Purge Done",
		type: "normal",
		variables: {
			...PurgeVariableDefinitions,
			purge_deleted: {
				type: "number",
				description: "The number of messages successfully deleted.",
				example: 25
			},
			purge_failed: {
				type: "number",
				description: "The number of selected messages that could not be deleted.",
				example: 0
			},
			transcript_url: {
				type: "string",
				description:
					"The encrypted transcript URL, or null when unavailable or disabled.",
				example: "https://transcripts.example/t/example#key",
				nullable: true
			},
			transcript_failed: {
				type: "boolean",
				description: "Whether deletion completed but transcript generation failed.",
				example: false
			}
		},
		default: {
			content: "Successfully deleted **${purge_deleted}** {{#if purge_deleted == 1}}message{{else}}messages{{/if}} in ${channel_mention}{{#if user_mention}} from ${user_mention}{{/if}}.{{#if transcript_url}} [View transcript](${transcript_url}){{/if}}{{#if purge_failed > 0}}\n**${purge_failed}** selected {{#if purge_failed == 1}}message could{{else}}messages could{{/if}} not be deleted.{{/if}}{{#if transcript_failed}}\nThe transcript could not be created.{{/if}}",
			allowed_mentions: { parse: [] }
		}
	}
});
