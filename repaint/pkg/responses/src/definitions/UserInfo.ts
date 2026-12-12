import { ButtonStyle, ComponentType } from "@discordjs/core";

import { defineResponses } from "../responses/Define.js";
import { CARD_FLAGS, card, divider, row, text } from "./Cards.js";
import { TargetUserVariableDefinitions } from "../responses/variables/Users.js";
import { UserInfoVariableDefinitions } from "../responses/variables/UserInfo.js";

const TargetIDVariableDefinitions = {
	target_id: TargetUserVariableDefinitions.target_id
};

/** Configurable responses used by the user-information command and component. */
export const UserInfoResponseDefinitions = defineResponses({
	"user_info.target_not_found": {
		label: "User Info Target Not Found",
		type: "error",
		variables: {},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Invalid Argument**\nI couldn't find that user. Provide a user mention or ID."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},
	"user_info.fetch_failed": {
		label: "User Info Fetch Failed",
		type: "error",
		variables: TargetIDVariableDefinitions,
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						text(
							"**Action Failed**\nFailed to fetch information for user `${target_id}`."
						)
					],
					0xed4245
				)
			],
			allowed_mentions: { parse: [] }
		}
	},

	"user_info.details": {
		label: "User Info Details",
		type: "normal",
		variables: {
			...TargetUserVariableDefinitions,
			...UserInfoVariableDefinitions
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card(
					[
						{
							type: ComponentType.Section,
							components: [
								text(
									"# @${target_username}\n" +
										"-# ID: `${target_id}`\n" +
										"**Account Created:** <t:${target_account_created_timestamp}:R>" +
										"{{#if target_member_joined_timestamp}}\n**Joined Server:** <t:${target_member_joined_timestamp}:R>{{/if}}" +
										"{{#if target_member_timeout_expires_timestamp}}\n**Timed Out Until:** <t:${target_member_timeout_expires_timestamp}:F>{{/if}}"
								)
							],
							accessory: {
								type: ComponentType.Thumbnail,
								media: { url: "${target_global_avatar_url}" }
							}
						},
						{ $if: "target_is_banned", $then: divider },
						{
							$if: "target_is_banned",
							$then: text(
								"## Banned\n{{#if target_ban_reason}}${target_ban_reason}{{else}}No reason provided.{{/if}}"
							)
						},
						divider,
						row([
							{
								type: ComponentType.Button,
								style: ButtonStyle.Secondary,
								label: "Search Infractions",
								custom_id: "infraction-search:${target_id}"
							}
						])
					],
					{ $if: "target_is_banned", $then: 0x992d22 }
				)
			],
			allowed_mentions: { parse: [] }
		}
	}
});
