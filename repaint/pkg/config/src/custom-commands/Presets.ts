import type { CustomCommandPermission, CustomCommandPunishment } from "./Schema.js";

/**
 * A custom command before defaults are applied, as stored in the configuration.
 */
export type CustomCommandInput = Record<string, unknown> & { name: string };

/**
 * The permission each punishment needs, matching the built-in commands.
 */
export const PunishmentPermissions: Record<CustomCommandPunishment, CustomCommandPermission> = {
	Warn: "ModerateMembers",
	Mute: "ModerateMembers",
	Unmute: "ModerateMembers",
	Kick: "KickMembers",
	Ban: "BanMembers",
	Unban: "BanMembers"
};

/**
 * How each punishment reads in a description.
 */
const PunishmentVerbs: Record<CustomCommandPunishment, string> = {
	Warn: "Warn",
	Mute: "Mute",
	Unmute: "Unmute",
	Kick: "Kick",
	Ban: "Ban",
	Unban: "Unban"
};

/**
 * The presets the dashboard offers for a new command.
 */
export const CustomCommandPresetNames = [
	"Blank",
	"Warn",
	"Mute",
	"Kick",
	"Ban",
	"Unmute",
	"Unban",
	"Member review"
] as const;

/**
 * A preset for a new command.
 */
export type CustomCommandPresetName = (typeof CustomCommandPresetNames)[number];

/**
 * Creates a new command from a preset.
 *
 * @param preset The preset.
 * @param name The command name.
 * @returns The command, ready to edit.
 */
export function createCustomCommandPreset(
	preset: CustomCommandPresetName,
	name: string
): CustomCommandInput {
	if (preset === "Blank")
		return {
			name,
			description: "A custom command.",
			steps: [{ type: "Reply", template: { content: "Hello, ${executor_mention}!" } }]
		};

	if (preset === "Member review") return createReviewPreset(name);

	return createPunishmentPreset({ name, action: preset });
}

/**
 * Creates a punishment command that takes a member, an optional duration, and a reason.
 *
 * @param data The command name, the punishment, and optionally a fixed reason and duration.
 * @returns The command.
 */
export function createPunishmentPreset(data: {
	name: string;
	action: CustomCommandPunishment;
	description?: string;
	reason?: string | null;
	duration?: string | null;
}): CustomCommandInput {
	const { name, action } = data;
	const isUnban = action === "Unban";
	// Fixed values, as converted punishment commands have, replace the matching argument.
	const hasDurationArgument =
		data.duration === undefined && ["Warn", "Mute", "Ban"].includes(action);
	const hasReasonArgument = data.reason === undefined;

	const args: Record<string, unknown>[] = [
		{
			name: isUnban ? "user" : "member",
			description: isUnban
				? "The user to unban."
				: `The member to ${action.toLowerCase()}.`,
			type: isUnban ? "user" : "member",
			required: true
		}
	];

	if (hasDurationArgument)
		args.push({
			name: "duration",
			description: action === "Mute" ? "How long to mute them." : "When it expires.",
			type: "duration"
		});

	if (hasReasonArgument) args.push({ name: "reason", description: "Why.", type: "text" });

	return {
		name,
		description: data.description ?? `${PunishmentVerbs[action]} a member.`,
		permissions: [PunishmentPermissions[action]],
		arguments: args,
		steps: [
			{
				type: "Punish",
				id: "punishment",
				action,
				user: isUnban ? "args.user" : "args.member",
				reason: hasReasonArgument ? "${args.reason}" : (data.reason ?? ""),
				duration: hasDurationArgument ? "${args.duration}" : (data.duration ?? ""),
				respond: true
			}
		]
	};
}

/**
 * Creates a command that summarizes a member's recent infractions.
 */
function createReviewPreset(name: string): CustomCommandInput {
	return {
		name,
		description: "Review a member's recent infractions.",
		permissions: ["ModerateMembers"],
		ephemeral: true,
		arguments: [
			{
				name: "member",
				description: "The member to review.",
				type: "member",
				required: true
			}
		],
		steps: [
			{ type: "GetInfractions", id: "history", user: "args.member", limit: 5 },
			{
				type: "If",
				condition: "steps.history.count == 0",
				// oxlint-disable-next-line unicorn/no-thenable -- A branch is a list of steps.
				then: [
					{
						type: "Reply",
						template: { content: "${args.member.mention} has no infractions." }
					},
					{ type: "Stop" }
				]
			},
			{
				type: "Reply",
				template: {
					embeds: [
						{
							title: "${args.member.display_name}",
							description:
								"Their ${steps.history.count} most recent infractions.",
							fields: {
								$each: "steps.history.infractions",
								$as: "entry",
								$template: {
									name: "${entry.title}",
									value: "${entry.value}"
								}
							}
						}
					]
				}
			}
		]
	};
}
