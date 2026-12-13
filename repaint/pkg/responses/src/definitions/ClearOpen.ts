import { defineResponses } from "../responses/Define.js";
import { card, CARD_FLAGS, text } from "./Cards.js";
import { ExecutorMemberVariableDefinitions } from "../responses/Variables.js";

/**
 * Variables describing a clear of every open report or ban request, before or after it runs.
 */
const ClearOpenVariables = {
	...ExecutorMemberVariableDefinitions,
	clear_count: {
		type: "number",
		description: "How many were cleared, or would be when the clear is confirmed.",
		example: 12
	}
} as const;

/**
 * A card with one block of text.
 *
 * @param content The text.
 * @param accent The card's accent color.
 * @returns The response template.
 */
function cardTemplate(content: string, accent: number) {
	return {
		flags: CARD_FLAGS,
		components: [card([text(content)], accent)],
		allowed_mentions: { parse: [] }
	};
}

/**
 * Builds the responses of one clear command.
 *
 * @param title What the responses are labelled with, such as "Clear Reports".
 * @param one The singular name of what's cleared, such as "open report".
 * @param many The plural name.
 * @param what What clearing does to each, shown before confirming.
 * @returns The response definitions, keyed by their last part.
 */
function clearResponses(title: string, one: string, many: string, what: string) {
	const noun = `{{#if clear_count == 1}}${one}{{else}}${many}{{/if}}`;

	return {
		none: {
			label: `${title} None Open`,
			type: "error",
			variables: ExecutorMemberVariableDefinitions,
			default: cardTemplate(`**Nothing to Clear**\nThere are no ${many}.`, 0xed4245)
		},
		not_allowed: {
			label: `${title} Not Allowed`,
			type: "error",
			variables: ExecutorMemberVariableDefinitions,
			default: cardTemplate(
				"**Invalid Permissions**\nOnly the member who ran this command can confirm or cancel it.",
				0xed4245
			)
		},
		confirm: {
			label: `${title} Confirmation`,
			type: "normal",
			variables: ClearOpenVariables,
			default: cardTemplate(
				`Clear **\${clear_count}** ${noun}?\n${what}\n-# This can't be undone. It expires in a minute.`,
				0xfee75c
			)
		},
		expired: {
			label: `${title} Expired`,
			type: "normal",
			variables: ClearOpenVariables,
			default: cardTemplate(
				"This confirmation expired, so nothing was cleared. Run the command again to clear them.",
				0x23272a
			)
		},
		cancelled: {
			label: `${title} Cancelled`,
			type: "normal",
			variables: ClearOpenVariables,
			default: cardTemplate("Cancelled. Nothing was cleared.", 0x23272a)
		},
		done: {
			label: `${title} Done`,
			type: "normal",
			variables: ClearOpenVariables,
			default: cardTemplate(`Cleared **\${clear_count}** ${noun}.`, 0x57f287)
		}
	} as const;
}

const Reports = clearResponses(
	"Clear Reports",
	"open message report",
	"open message reports",
	"Each is disregarded, as if a reviewer pressed Disregard, and its review post is updated."
);

const BanRequests = clearResponses(
	"Clear Ban Requests",
	"open ban request",
	"open ban requests",
	"Each is disregarded, as if a reviewer pressed Disregard: nobody is banned, timeouts the requests gave are lifted, and review posts are updated."
);

export const ClearOpenResponseDefinitions = defineResponses({
	"clear_reports.none": Reports.none,
	"clear_reports.not_allowed": Reports.not_allowed,
	"clear_reports.confirm": Reports.confirm,
	"clear_reports.expired": Reports.expired,
	"clear_reports.cancelled": Reports.cancelled,
	"clear_reports.done": Reports.done,
	"clear_ban_requests.none": BanRequests.none,
	"clear_ban_requests.not_allowed": BanRequests.not_allowed,
	"clear_ban_requests.confirm": BanRequests.confirm,
	"clear_ban_requests.expired": BanRequests.expired,
	"clear_ban_requests.cancelled": BanRequests.cancelled,
	"clear_ban_requests.done": BanRequests.done
});
