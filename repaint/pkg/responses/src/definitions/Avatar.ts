import { ComponentType } from "@discordjs/core";
import { defineResponses } from "../responses/Define.js";
import { CARD_FLAGS, card, text } from "./Cards.js";
import { TargetUserVariableDefinitions } from "../responses/variables/Users.js";
import { UserInfoVariableDefinitions } from "../responses/variables/UserInfo.js";

/**
 * Configurable responses used by the avatar command.
 */
export const AvatarResponseDefinitions = defineResponses({
	"avatar.target_not_found": {
		label: "Avatar Target Not Found",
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
	"avatar.done": {
		label: "Avatar Done",
		type: "normal",
		variables: {
			...TargetUserVariableDefinitions,
			target_member_avatar_url: UserInfoVariableDefinitions.target_member_avatar_url
		},
		default: {
			flags: CARD_FLAGS,
			components: [
				card([
					text(
						"### @${target_username}'s Avatar\n[Global Avatar URL](${target_global_avatar_url}){{#if target_member_avatar_url}}\n[Server Avatar URL](${target_member_avatar_url}){{/if}}"
					),
					{
						type: ComponentType.MediaGallery,
						items: [{ media: { url: "${target_global_avatar_url}" } }]
					},
					text("-# User ID: ${target_id}")
				])
			],
			allowed_mentions: { parse: [] }
		}
	}
});
