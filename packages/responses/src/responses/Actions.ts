/**
 * Built-in actions a message button or dropdown option can run.
 *
 * A template marks a button or option with `$action`, and with `$target` when the action works on
 * something specific. When the message is rendered, these become a custom ID the bot routes to
 * the action. Actions only depend on that ID and on who clicked, so any message can use them.
 */

/** What an action works on. */
export type ResponseActionTarget = "user" | "message_report" | "ban_request" | "detection_case";

/** Where an action can be placed. */
export type ResponseActionPlacement = "button" | "option";

/** One built-in action. */
export interface ResponseActionDefinition {
	/** The action's stable ID, stored in templates. */
	readonly id: string;

	/** The action's name, shown in the editor. */
	readonly label: string;

	/** One line on what the action does, shown in the editor. */
	readonly description: string;

	/** What the action works on, or null when it only needs whoever clicked. */
	readonly target: ResponseActionTarget | null;

	/** Whether a missing target falls back to whoever clicked. */
	readonly targetDefaultsToClicker?: boolean;

	/** Where the action can be placed. */
	readonly placements: readonly ResponseActionPlacement[];

	/** The group the editor lists the action under. */
	readonly group: string;
}

/** Every built-in action, in the order the editor lists them. */
export const RESPONSE_ACTIONS = [
	{
		id: "report.resolve",
		label: "Resolve report",
		description: "Marks the report as handled.",
		target: "message_report",
		placements: ["button", "option"],
		group: "Message reports"
	},
	{
		id: "report.disregard",
		label: "Disregard report",
		description: "Closes the report without action.",
		target: "message_report",
		placements: ["button", "option"],
		group: "Message reports"
	},
	{
		id: "report.delete_message",
		label: "Delete reported message",
		description: "Deletes the message that was reported.",
		target: "message_report",
		placements: ["button", "option"],
		group: "Message reports"
	},
	{
		id: "report.delete_reference",
		label: "Delete replied-to message",
		description: "Deletes the message the reported message replied to.",
		target: "message_report",
		placements: ["button", "option"],
		group: "Message reports"
	},
	{
		id: "report.warn",
		label: "Warn reported user",
		description: "Opens a form to warn the reported user.",
		target: "message_report",
		placements: ["button", "option"],
		group: "Message reports"
	},
	{
		id: "report.mute",
		label: "Mute reported user",
		description: "Opens a form to mute the reported user.",
		target: "message_report",
		placements: ["button", "option"],
		group: "Message reports"
	},
	{
		id: "report.kick",
		label: "Kick reported user",
		description: "Opens a form to kick the reported user.",
		target: "message_report",
		placements: ["button", "option"],
		group: "Message reports"
	},
	{
		id: "report.ban",
		label: "Ban reported user",
		description: "Opens a form to ban the reported user.",
		target: "message_report",
		placements: ["button", "option"],
		group: "Message reports"
	},
	{
		id: "ban_request.accept",
		label: "Accept ban request",
		description: "Bans the user the request is about.",
		target: "ban_request",
		placements: ["button", "option"],
		group: "Ban requests"
	},
	{
		id: "ban_request.deny",
		label: "Deny ban request",
		description: "Turns the request down, asking for a reason when required.",
		target: "ban_request",
		placements: ["button", "option"],
		group: "Ban requests"
	},
	{
		id: "ban_request.disregard",
		label: "Disregard ban request",
		description: "Closes the request without a decision.",
		target: "ban_request",
		placements: ["button", "option"],
		group: "Ban requests"
	},
	{
		id: "case.confirm",
		label: "Confirm case",
		description:
			"Confirms an AI Auto Moderation case and runs what its flow proposed. A case whose alert can't show everything only deletes.",
		target: "detection_case",
		placements: ["button", "option"],
		group: "AI Auto Moderation"
	},
	{
		id: "case.dismiss",
		label: "Mark case as a false positive",
		description: "Closes the case and undoes what it did where it can.",
		target: "detection_case",
		placements: ["button", "option"],
		group: "AI Auto Moderation"
	},
	{
		id: "case.delete_messages",
		label: "Delete flagged messages",
		description: "Deletes every message the case flagged, as whoever clicked.",
		target: "detection_case",
		placements: ["button", "option"],
		group: "AI Auto Moderation"
	},
	{
		id: "case.warn",
		label: "Warn flagged member",
		description: "Opens a form to warn the case's member as whoever clicked.",
		target: "detection_case",
		placements: ["button", "option"],
		group: "AI Auto Moderation"
	},
	{
		id: "case.mute",
		label: "Mute flagged member",
		description: "Opens a form to mute the case's member as whoever clicked.",
		target: "detection_case",
		placements: ["button", "option"],
		group: "AI Auto Moderation"
	},
	{
		id: "case.kick",
		label: "Kick flagged member",
		description: "Opens a form to kick the case's member as whoever clicked.",
		target: "detection_case",
		placements: ["button", "option"],
		group: "AI Auto Moderation"
	},
	{
		id: "case.ban",
		label: "Ban flagged member",
		description: "Opens a form to ban the case's member as whoever clicked.",
		target: "detection_case",
		placements: ["button", "option"],
		group: "AI Auto Moderation"
	},
	{
		id: "message.dismiss",
		label: "Dismiss",
		description:
			"Removes the message it's on. Only works on a message only the clicker can see, such as a reply to them.",
		target: null,
		placements: ["button"],
		group: "Messages"
	},
	{
		id: "user.info",
		label: "User info",
		description: "Shows details about a user. Without a user, shows whoever clicked.",
		target: "user",
		targetDefaultsToClicker: true,
		placements: ["button", "option"],
		group: "Users"
	}
] as const satisfies readonly ResponseActionDefinition[];

/** A built-in action's ID. */
export type ResponseActionId = (typeof RESPONSE_ACTIONS)[number]["id"];

/** Built-in actions keyed by ID. */
const ActionsById: ReadonlyMap<string, ResponseActionDefinition> = new Map(
	RESPONSE_ACTIONS.map(action => [action.id, action])
);

/**
 * Finds a built-in action.
 *
 * @param id The action's ID.
 * @returns The action, or undefined when there is none with that ID.
 */
export function getResponseAction(id: string): ResponseActionDefinition | undefined {
	return ActionsById.get(id);
}

/** The custom ID prefix of a button that runs an action. */
export const ACTION_BUTTON_PREFIX = "ta:";

/** The custom ID prefix of a dropdown whose options run actions. */
export const ACTION_SELECT_PREFIX = "tas:";

/** An action and its target, decoded from a custom ID or option value. */
export interface ResponseActionInvocation {
	/** The action's ID. */
	readonly action: string;

	/** What it works on, or an empty string when nothing was given. */
	readonly target: string;
}

/**
 * Encodes an action as a button custom ID. The position keeps two buttons with the same action
 * and target unique, which Discord requires.
 *
 * @param action The action's ID.
 * @param target What it works on.
 * @param position The button's position among the message's action buttons.
 * @returns The custom ID.
 */
export function encodeActionButton(action: string, target: string, position: number): string {
	return `${ACTION_BUTTON_PREFIX}${action}:${target}:${position}`;
}

/**
 * Encodes an action as a dropdown option value.
 *
 * @param action The action's ID.
 * @param target What it works on.
 * @returns The option value.
 */
export function encodeActionOption(action: string, target: string): string {
	return `${action}:${target}`;
}

/**
 * Decodes an action button's custom ID or an action dropdown option's value.
 *
 * @param value The custom ID or option value.
 * @returns The action and its target, or null when the value isn't an action.
 */
export function decodeAction(value: string): ResponseActionInvocation | null {
	const body = value.startsWith(ACTION_BUTTON_PREFIX)
		? value.slice(ACTION_BUTTON_PREFIX.length)
		: value;
	const [action = "", target = ""] = body.split(":");
	return getResponseAction(action) ? { action, target } : null;
}
