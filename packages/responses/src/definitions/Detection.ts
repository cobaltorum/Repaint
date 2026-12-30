import { ButtonStyle, ComponentType, MessageFlags } from "@discordjs/core";

import { defineResponses } from "../responses/Define.js";
import { CARD_FLAGS, actionButton, card, divider, row, text } from "./Cards.js";

/**
 * What every state of a case's alert can show.
 */
const AlertVariableDefinitions = {
	detection_case_id: {
		type: "number",
		description: "The case's ID.",
		example: 42
	},
	detection_flow_name: {
		type: "string",
		description: "The flow that opened the case.",
		example: "Content Analysis"
	},
	detection_target: {
		type: "string",
		description: "Who or what the case is about.",
		example: "<@123456789012345678> (`123456789012345678`)"
	},
	detection_content: {
		type: "string",
		description: "Links to the flagged messages, with their text where it may be shown.",
		example: "[Jump to message](https://discord.com/channels/1/2/3) in <#2>",
		nullable: true
	},
	detection_media: {
		type: "string",
		description: "Links to the flagged messages' files, hidden until clicked.",
		example: "||[File 1](https://cdn.discordapp.com/attachments/1/2/image.png)||",
		nullable: true
	},
	detection_files: {
		type: "collection",
		description:
			"The flagged messages' images and videos, up to 10, for a Media Gallery. Loop over them with `$each`. Empty when `detection_media` is.",
		items: {
			url: {
				type: "string",
				description: "The file's link on Discord.",
				example: "https://cdn.discordapp.com/attachments/1/2/image.png"
			}
		},
		example: [{ url: "https://cdn.discordapp.com/attachments/1/2/image.png" }]
	},
	detection_signals: {
		type: "string",
		description: "What was detected, and how confident each result is.",
		example: "Scams (92% confident)"
	},
	detection_status: {
		type: "string",
		description: "The case's state.",
		example: "Waiting for review"
	},
	detection_score: {
		type: "number",
		description: "The case's score.",
		example: 100
	},
	detection_actions: {
		type: "string",
		description: "What the case's flow proposed or did.",
		example: "Delete messages: waiting for review",
		nullable: true
	},
	detection_deletions: {
		type: "string",
		description:
			"Who deleted flagged messages, from the alert, the dashboard or Discord itself, one line each.",
		example: "<@123456789012345678> deleted 1 message from the alert",
		nullable: true
	},
	detection_not_checked: {
		type: "string",
		description: "What couldn't be checked.",
		example: "Images and files: not supported",
		nullable: true
	},
	detection_mentions: {
		type: "string",
		description: "Mentions of the alert roles, on a new alert only.",
		example: "<@&123456789012345678>",
		nullable: true
	},
	detection_member_id: {
		type: "string",
		description: "The member the case is about, when it's about one.",
		example: "123456789012345678",
		nullable: true
	},
	detection_is_reviewable: {
		type: "string",
		description:
			"Set while moderators can still review the case from this alert, and it shows the case's content.",
		example: "yes",
		nullable: true
	},
	detection_can_confirm: {
		type: "string",
		description:
			"Set when the case can be confirmed, because the alert shows everything it holds.",
		example: "yes",
		nullable: true
	},
	detection_can_confirm_deleting: {
		type: "string",
		description:
			"Set when the alert can't show everything the case holds, so confirming only deletes.",
		example: "yes",
		nullable: true
	},
	detection_can_punish: {
		type: "string",
		description: "Set when the case is about a member who can be punished from the alert.",
		example: "yes",
		nullable: true
	},
	detection_reviewer_id: {
		type: "string",
		description: "The moderator who reviewed the case, if one did.",
		example: "123456789012345678",
		nullable: true
	},
	detection_opened_timestamp: {
		type: "number",
		description: "When the case opened, as a Unix timestamp.",
		example: 1_767_000_000
	},
	detection_updated_timestamp: {
		type: "number",
		description: "When the case last changed, as a Unix timestamp.",
		example: 1_767_000_600
	}
} as const;

/**
 * What moderators can do from an alert while its case can still be reviewed. Who may is checked
 * when they click. Confirming a case the alert can't show in full only deletes, and says so.
 */
const REVIEW_COMPONENTS = [
	{ $if: "detection_is_reviewable", $then: divider },
	{
		$if: "detection_is_reviewable",
		$then: row([
			{
				$if: "detection_can_confirm",
				$then: actionButton(
					ButtonStyle.Success,
					"Confirm",
					"case.confirm",
					"${detection_case_id}"
				)
			},
			{
				$if: "detection_can_confirm_deleting",
				$then: actionButton(
					ButtonStyle.Danger,
					"Confirm and Delete Only",
					"case.confirm",
					"${detection_case_id}"
				)
			},
			actionButton(
				ButtonStyle.Secondary,
				"False Positive",
				"case.dismiss",
				"${detection_case_id}"
			)
		])
	},
	{
		$if: "detection_is_reviewable",
		$then: row([
			{
				type: ComponentType.StringSelect,
				custom_id: "detection-case-more",
				placeholder: "More actions",
				options: [
					{
						label: "Delete Flagged Messages",
						description: "Delete every message this case flagged.",
						$action: "case.delete_messages",
						$target: "${detection_case_id}"
					},
					...(["Warn", "Mute", "Kick", "Ban"] as const).map(action => ({
						$if: "detection_can_punish",
						$then: {
							label: `${action} Member`,
							description: `${action} the case's member as yourself.`,
							$action: `case.${action.toLowerCase()}`,
							$target: "${detection_case_id}"
						}
					}))
				]
			}
		])
	}
] as const;

/**
 * The parts of a moderator's reply after using an alert.
 */
const ReplyVariableDefinitions = {
	detection_reply: {
		type: "string",
		description: "What happened, or why it didn't.",
		example: "The case is confirmed. Its alert shows what ran."
	}
} as const;

/**
 * Builds a case alert in one state: who it's about and what was flagged, then its status, what
 * was detected, what the flow did, and what couldn't be checked. Who an alert mentions is decided
 * by Repaint, whatever the template says.
 *
 * @param label The response's name.
 * @param title The state, shown as the card's heading.
 * @param accent The card's colour for this state.
 * @returns The definition.
 */
function createAlert(label: string, title: string, accent: number) {
	return {
		label,
		type: "normal",
		variables: AlertVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				{ $if: "detection_mentions", $then: text("${detection_mentions}") },
				{
					$if: "detection_media",
					$then: {
						type: ComponentType.MediaGallery,
						items: [
							{
								$each: "detection_files",
								$as: "file",
								$template: { media: { url: "${file.url}" }, spoiler: true }
							}
						]
					}
				},
				card(
					[
						text(
							`# ${title}: \${detection_flow_name}\n` +
								"-# Case `${detection_case_id}`\n" +
								"**Target:** ${detection_target}"
						),
						{
							$if: "detection_content",
							$then: text("**Flagged messages**\n${detection_content}")
						},
						divider,
						text(
							"## Status\n" +
								"${detection_status}, score ${detection_score}" +
								"{{#if detection_reviewer_id}}\nReviewed by <@${detection_reviewer_id}> (`${detection_reviewer_id}`){{/if}}\n" +
								"**Signals:** ${detection_signals}" +
								"{{#if detection_actions}}\n**Actions**\n${detection_actions}{{/if}}" +
								"{{#if detection_deletions}}\n**Deleted messages**\n${detection_deletions}{{/if}}" +
								"{{#if detection_not_checked}}\n**Not checked**\n${detection_not_checked}{{/if}}\n" +
								"-# Opened <t:${detection_opened_timestamp}:R>, updated <t:${detection_updated_timestamp}:R>"
						),
						...REVIEW_COMPONENTS
					],
					accent
				)
			],
			allowed_mentions: { parse: [] }
		}
	} as const;
}

/**
 * A short card about alerts themselves, with nothing flagged in it.
 *
 * @param title The card's heading.
 * @param body What it says.
 * @param accent The card's colour.
 * @returns The default message.
 */
function createNotice(title: string, body: string, accent: number) {
	return {
		flags: CARD_FLAGS,
		components: [card([text(`## ${title}\n${body}`)], accent)],
		allowed_mentions: { parse: [] }
	} as const;
}

/**
 * The messages AI Auto Moderation posts in its alert channel. A case has one alert, edited as it
 * changes, so each state has its own response and colour.
 */
export const DetectionResponseDefinitions = defineResponses({
	"detection.alert_open": createAlert("Case Alert: Waiting", "Flagged", 0xed4245),
	"detection.alert_auto_resolved": createAlert(
		"Case Alert: Handled Automatically",
		"Handled",
		0x9b59b6
	),
	"detection.alert_confirmed": createAlert("Case Alert: Confirmed", "Confirmed", 0x57f287),
	"detection.alert_dismissed": createAlert("Case Alert: False Positive", "Dismissed", 0x99aab5),
	"detection.alert_expired": createAlert("Case Alert: Expired", "Expired", 0x4e5058),

	"detection.reply_done": {
		label: "Case Review Done",
		type: "normal",
		variables: ReplyVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [card([text("${detection_reply}")], 0x57f287)],
			allowed_mentions: { parse: [] }
		}
	},

	"detection.reply_refused": {
		label: "Case Review Refused",
		type: "error",
		variables: ReplyVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [card([text("${detection_reply}")], 0xed4245)],
			allowed_mentions: { parse: [] }
		}
	},

	"logging.detection_case": {
		label: "AI Auto Moderation Case Log",
		type: "normal",
		variables: {
			detection_case_id: AlertVariableDefinitions.detection_case_id,
			detection_flow_name: AlertVariableDefinitions.detection_flow_name,
			detection_target: AlertVariableDefinitions.detection_target,
			detection_signals: AlertVariableDefinitions.detection_signals,
			detection_status: AlertVariableDefinitions.detection_status,
			detection_score: AlertVariableDefinitions.detection_score,
			detection_actions: AlertVariableDefinitions.detection_actions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"## Case: ${detection_flow_name}\n" +
								"-# Case `${detection_case_id}`\n" +
								"**Target:** ${detection_target}\n" +
								"${detection_status}, score ${detection_score}\n" +
								"**Signals:** ${detection_signals}" +
								"{{#if detection_actions}}\n**Actions**\n${detection_actions}{{/if}}"
						)
					],
					0x9b59b6
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"detection.close_offer": {
		label: "Case Close Offer",
		type: "normal",
		variables: { detection_case_id: AlertVariableDefinitions.detection_case_id },
		default: {
			flags: CARD_FLAGS | MessageFlags.Ephemeral,
			components: [
				text(
					"Confirm the case too, or keep it open?\n-# Confirming also runs anything its flow is still waiting to do."
				),
				row([
					actionButton(
						ButtonStyle.Success,
						"Confirm case",
						"case.confirm",
						"${detection_case_id}"
					),
					actionButton(ButtonStyle.Secondary, "Keep open", "message.dismiss", "")
				])
			],
			allowed_mentions: { parse: [] }
		}
	},

	"detection.alert_mention": {
		label: "Case Alert: Mention",
		type: "normal",
		variables: {
			detection_case_id: AlertVariableDefinitions.detection_case_id,
			detection_mentions: {
				type: "string",
				description: "Mentions of the alert roles.",
				example: "<@&123456789012345678>"
			},
			detection_alert_url: {
				type: "string",
				description: "A link to the case's alert.",
				example: "https://discord.com/channels/100000000000000000/100000000000000001/100000000000000002"
			},
			detection_is_escalated: {
				type: "boolean",
				description:
					"Whether a flow escalated the case, rather than its score climbing.",
				example: true
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				text(
					"${detection_mentions} [Case `${detection_case_id}`](${detection_alert_url}) {{#if detection_is_escalated}}was escalated{{else}}got worse{{/if}}. Its alert above is up to date."
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"detection.alert_removed": {
		label: "Case Alert: Removed",
		type: "normal",
		variables: { detection_case_id: AlertVariableDefinitions.detection_case_id },
		default: createNotice(
			"Alert removed",
			"This case's data is no longer kept.\n-# Case `${detection_case_id}`",
			0x4e5058
		)
	},

	"detection.alerts_paused": {
		label: "Alerts Paused",
		type: "normal",
		variables: {
			detection_pause_reason: {
				type: "string",
				description: "Why alerts are paused.",
				example: "The alert channel isn't age-restricted."
			}
		},
		default: createNotice(
			"Alerts paused",
			"${detection_pause_reason} Cases are still recorded, and alerts resume once this is fixed.",
			0x4e5058
		)
	},

	"detection.peak_started": {
		label: "Peak Started",
		type: "normal",
		variables: {
			detection_peak: {
				type: "string",
				description: "What's happening.",
				example: "#general is far busier than usual, up to 80 messages a minute."
			},
			detection_peak_started_timestamp: {
				type: "number",
				description: "When it started, in seconds.",
				example: 1_764_849_600
			},
			detection_peak_minutes: {
				type: "number",
				description: "How long it has lasted, in minutes.",
				example: 1
			},
			detection_mentions: {
				type: "string",
				description: "Mentions of the roles peaks mention.",
				example: "<@&123456789012345678>",
				nullable: true
			}
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				{ $if: "detection_mentions", $then: text("${detection_mentions}") },
				card(
					[
						text(
							"## Active peak\n${detection_peak}\nSince <t:${detection_peak_started_timestamp}:t>"
						)
					],
					0xfee75c
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"detection.peak_ended": {
		label: "Peak Ended",
		type: "normal",
		variables: {
			detection_peak: {
				type: "string",
				description: "What happened.",
				example: "#general is far busier than usual, up to 80 messages a minute."
			},
			detection_peak_started_timestamp: {
				type: "number",
				description: "When it started, in seconds.",
				example: 1_764_849_600
			},
			detection_peak_minutes: {
				type: "number",
				description: "How long it lasted, in minutes.",
				example: 6
			}
		},
		default: createNotice(
			"Peak over",
			"${detection_peak}\nFrom <t:${detection_peak_started_timestamp}:t>, ${detection_peak_minutes} min.",
			0x57f287
		)
	},

	"detection.alerts_resumed": {
		label: "Alerts Resumed",
		type: "normal",
		variables: {
			detection_missed_count: {
				type: "number",
				description: "How many cases had alerts that couldn't be posted while paused.",
				example: 3
			}
		},
		default: createNotice(
			"Alerts resumed",
			"Cases whose alerts were missed while paused: **${detection_missed_count}**.",
			0x57f287
		)
	},

	"detection.budget_low": {
		label: "AI Budget Low",
		type: "normal",
		variables: {
			detection_budget_used: {
				type: "number",
				description: "How much of the month's AI budget is used, in percent.",
				example: 80
			},
			detection_budget_resets_timestamp: {
				type: "number",
				description: "When the budget resets, as a Unix timestamp.",
				example: 1_767_225_600
			}
		},
		default: createNotice(
			"AI budget at ${detection_budget_used}%",
			"This server has used most of this month's AI budget. Once it's used up, AI Auto Moderation pauses until <t:${detection_budget_resets_timestamp}:D>. Automod and your other rules keep working.",
			0xf0b232
		)
	},

	"detection.budget_used": {
		label: "AI Budget Used Up",
		type: "normal",
		variables: {
			detection_budget_used: {
				type: "number",
				description: "How much of the month's AI budget is used, in percent.",
				example: 80
			},
			detection_budget_resets_timestamp: {
				type: "number",
				description: "When the budget resets, as a Unix timestamp.",
				example: 1_767_225_600
			}
		},
		default: createNotice(
			"AI budget used up",
			"This server has used all of this month's AI budget, so AI Auto Moderation is paused until <t:${detection_budget_resets_timestamp}:D>. Automod and your other rules keep working.",
			0xed4245
		)
	}
});
