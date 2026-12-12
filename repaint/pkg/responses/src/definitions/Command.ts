import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, text, usage } from "./Cards.js";
import { ExecutorMemberVariableDefinitions } from "../responses/variables/Members.js";

/** Configurable responses used by command handling. */
export const CommandResponseDefinitions = defineResponses({
	"command.disabled": {
		label: "Command Disabled",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			command_name: {
				type: "string",
				description: "The name of the disabled command.",
				example: "warn"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Config Error**\nThe `${command_name}` command is disabled in this server."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"command.permission_denied": {
		label: "Command Permission Denied",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			command_name: {
				type: "string",
				description: "The name of the command the member tried to use.",
				example: "warn"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou do not have permission to use the `${command_name}` command."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"command.server_permission_denied": {
		label: "Command Server Permission Denied",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			command_name: {
				type: "string",
				description: "The name of the command the member tried to use.",
				example: "warn"
			},
			channel_id: {
				type: "string",
				description: "The Discord ID of the channel where the command was used.",
				example: "123456789012345678"
			},
			channel_name: {
				type: "string",
				description: "The name of the channel where the command was used.",
				example: "general"
			},
			channel_mention: {
				type: "string",
				description: "A mention for the channel where the command was used.",
				example: "<#123456789012345678>"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou do not have permission to use application commands in this server."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"command.channel_permission_denied": {
		label: "Command Channel Permission Denied",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			command_name: {
				type: "string",
				description: "The name of the command the member tried to use.",
				example: "warn"
			},
			channel_id: {
				type: "string",
				description: "The Discord ID of the channel where the command was used.",
				example: "123456789012345678"
			},
			channel_name: {
				type: "string",
				description: "The name of the channel where the command was used.",
				example: "general"
			},
			channel_mention: {
				type: "string",
				description: "A mention for the channel where the command was used.",
				example: "<#123456789012345678>"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nYou do not have permission to use application commands in ${channel_mention}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"command.disabled_in_channel": {
		label: "Command Disabled In Channel",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			command_name: {
				type: "string",
				description: "The name of the command the member tried to use.",
				example: "warn"
			},
			channel_id: {
				type: "string",
				description: "The Discord ID of the channel where the command was used.",
				example: "123456789012345678"
			},
			channel_name: {
				type: "string",
				description: "The name of the channel where the command was used.",
				example: "general"
			},
			channel_mention: {
				type: "string",
				description: "A mention for the channel where the command was used.",
				example: "<#123456789012345678>"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Config Error**\nThe `${command_name}` command is disabled in ${channel_mention}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"command.all_disabled_in_channel": {
		label: "Command All Disabled In Channel",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			command_name: {
				type: "string",
				description: "The name of the command the member tried to use.",
				example: "warn"
			},
			channel_id: {
				type: "string",
				description: "The Discord ID of the channel where the command was used.",
				example: "123456789012345678"
			},
			channel_name: {
				type: "string",
				description: "The name of the channel where the command was used.",
				example: "general"
			},
			channel_mention: {
				type: "string",
				description: "A mention for the channel where the command was used.",
				example: "<#123456789012345678>"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Config Error**\nApplication commands are disabled in ${channel_mention}."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},
	"command.missing_argument": {
		label: "Custom Command Missing Argument",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			command_name: {
				type: "string",
				description: "The name of the command the member tried to use.",
				example: "review"
			},
			argument_name: {
				type: "string",
				description: "The name of the argument.",
				example: "member"
			},
			argument_description: {
				type: "string",
				description: "The description of the argument.",
				example: "The member to review."
			},
			command_usage: {
				type: "string",
				description: "How to use the command, such as `!review <member>`.",
				example: "!review <member>"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Missing Argument**\nThe `${argument_name}` argument is required.\nUsage: `${command_usage}`"
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"command.invalid_argument": {
		label: "Custom Command Invalid Argument",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			command_name: {
				type: "string",
				description: "The name of the command the member tried to use.",
				example: "review"
			},
			argument_name: {
				type: "string",
				description: "The name of the argument.",
				example: "member"
			},
			argument_description: {
				type: "string",
				description: "The description of the argument.",
				example: "The member to review."
			},
			command_usage: {
				type: "string",
				description: "How to use the command, such as `!review <member>`.",
				example: "!review <member>"
			},
			argument_problem: {
				type: "string",
				description: "What is wrong with the value, in plain words.",
				example: "That member isn't in this server."
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\n${argument_problem}\nUsage: `${command_usage}`"
						),
						...usage
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"command.cooldown": {
		label: "Custom Command Cooldown",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			command_name: {
				type: "string",
				description: "The name of the command the member tried to use.",
				example: "review"
			},
			cooldown_ends_timestamp: {
				type: "number",
				description: "When the command can run again, as a Unix timestamp in seconds.",
				example: 1767225600
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Cooldown**\nYou can use `${command_name}` again <t:${cooldown_ends_timestamp}:R>."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"command.failed": {
		label: "Custom Command Failed",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			command_name: {
				type: "string",
				description: "The name of the command the member tried to use.",
				example: "review"
			},
			failure_reason: {
				type: "string",
				description: "Why the command stopped, in plain words.",
				example: "The command ran too many steps."
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\nThe `${command_name}` command stopped: ${failure_reason}"
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},
	"command.prompt_expired": {
		label: "Custom Command Prompt Expired",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			command_name: {
				type: "string",
				description: "The name of the command whose prompt was pressed.",
				example: "review"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Action**\nThis prompt has expired. Run `${command_name}` again."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},
	"command.prompt_not_allowed": {
		label: "Custom Command Prompt Not Allowed",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			command_name: {
				type: "string",
				description: "The name of the command whose prompt was pressed.",
				example: "review"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Permissions**\nOnly the member who ran `${command_name}` can use these buttons."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},
	"command.prompt_already_pressed": {
		label: "Custom Command Prompt Already Pressed",
		type: "error",
		variables: {
			...ExecutorMemberVariableDefinitions,
			command_name: {
				type: "string",
				description: "The name of the command whose prompt was pressed.",
				example: "poll"
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card([text("**Invalid Action**\nYou already answered this.")], 0xed4245)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
