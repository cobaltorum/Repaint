import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, text, usage } from "./Cards.js";
import {
	ExecutorMemberVariableDefinitions,
	TargetMemberVariableDefinitions
} from "../responses/Variables.js";

/**
 * Variables shared by responses about one member whose nickname changes.
 */
const NicknameVariableDefinitions = {
	...ExecutorMemberVariableDefinitions,
	...TargetMemberVariableDefinitions
} as const;

/**
 * Variables describing a nickname change.
 */
const NicknameChangeVariableDefinitions = {
	...NicknameVariableDefinitions,
	previous_name: {
		type: "string",
		description: "The name the member was shown with before the change.",
		example: "!!!Hoisted"
	},
	nickname: {
		type: "string",
		description: "The member's new nickname.",
		example: "User A1B2C3D4"
	}
} as const;

/** The red used by every error embed. */
const ERROR_COLOR = 0xed4245;

/**
 * Configurable responses used by the nickname command.
 */
export const NicknameResponseDefinitions = defineResponses({
	"nickname.target_not_found": {
		label: "Nickname Target Not Found",
		type: "error",
		variables: ExecutorMemberVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nThat member could not be found in this server."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"nickname.nickname_required": {
		label: "Nickname Required",
		type: "error",
		variables: NicknameVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text("**Missing Argument**\nYou must provide the new nickname."),
						...usage
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"nickname.nickname_too_long": {
		label: "Nickname Too Long",
		type: "error",
		variables: NicknameVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nNicknames cannot be longer than 32 characters."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"nickname.no_nickname": {
		label: "Nickname Not Set",
		type: "error",
		variables: NicknameVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[text("**Invalid Action**\n${target_mention} doesn't have a nickname.")],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"nickname.hierarchy": {
		label: "Nickname Hierarchy",
		type: "error",
		variables: NicknameVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou cannot change the nickname of ${target_mention} because their highest role is equal to or above yours."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"nickname.bot_hierarchy": {
		label: "Nickname Bot Hierarchy",
		type: "error",
		variables: NicknameVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nI cannot change the nickname of ${target_mention} because their highest role is equal to or above mine."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"nickname.bot_permission": {
		label: "Nickname Bot Permission",
		type: "error",
		variables: NicknameVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nI need the **Manage Nicknames** permission to change nicknames."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"nickname.failed": {
		label: "Nickname Failed",
		type: "error",
		variables: NicknameVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\nThe nickname of ${target_mention} could not be changed. Please check my permissions and try again."
						)
					],
					ERROR_COLOR
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"nickname.set": {
		label: "Nickname Set",
		type: "normal",
		variables: NicknameChangeVariableDefinitions,
		default: {
			content: "Changed the nickname of ${target_mention} to `${nickname}`.",
			allowed_mentions: { parse: [] }
		}
	},

	"nickname.censored": {
		label: "Nickname Censored",
		type: "normal",
		variables: NicknameChangeVariableDefinitions,
		default: {
			content: "Censored the nickname of ${target_mention} to `${nickname}`.",
			allowed_mentions: { parse: [] }
		}
	},

	"nickname.cleared": {
		label: "Nickname Cleared",
		type: "normal",
		variables: {
			...NicknameVariableDefinitions,
			previous_name: {
				type: "string",
				description: "The nickname the member had before it was removed.",
				example: "Hoisted"
			}
		},
		default: {
			content: "Removed the nickname of ${target_mention}.",
			allowed_mentions: { parse: [] }
		}
	}
});
