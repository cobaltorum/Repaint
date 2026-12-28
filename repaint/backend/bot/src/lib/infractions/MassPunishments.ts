import { LabelBuilder, ModalBuilder, TextInputBuilder } from "@discordjs/builders";
import {
	ApplicationCommandType,
	ApplicationIntegrationType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody,
	Snowflake,
	TextInputStyle
} from "@discordjs/core";
import { Infraction, InfractionAction } from "@repaint/database";
import { ChatInputCommandInteraction, GuildMessage, Member } from "@repaint/discord-core";
import { ResponseRenderResult, createExecutorMemberVariables } from "@repaint/responses";
import { PermanentExpirationRegex, parseDuration } from "@repaint/utils";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";
import {
	PunishmentResult,
	ban,
	kick,
	mute,
	unban,
	unmute,
	warn
} from "@lib/infractions/Punishments.js";
import { findCommandRefusal } from "@lib/Permissions.js";
import { captureError, isDiscordNotFoundError } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";

/**
 * The most people one mass punishment takes.
 */
export const MASS_PUNISHMENT_LIMIT = 10;

/**
 * The start of the form's custom ID, before its command's name.
 */
export const MASS_FORM_PREFIX = "mass-punish:";

/**
 * One person at the start of a list's line, with the spaces or commas after them.
 */
const PERSON = /^(?:<@!?(\d{17,20})>|(\d{17,20})(?=[\s,<]|$))[\s,]*/;

/**
 * Each mass punishment, by its command's name: the command that does the same to one person, and
 * the permission both ask for by default.
 */
const MASS_PUNISHMENTS = {
	masswarn: {
		action: InfractionAction.Warn,
		single: "warn",
		done: "Warned",
		isTimed: true,
		permission: PermissionFlagsBits.ModerateMembers
	},
	massmute: {
		action: InfractionAction.Mute,
		single: "mute",
		done: "Muted",
		isTimed: true,
		permission: PermissionFlagsBits.ModerateMembers
	},
	massunmute: {
		action: InfractionAction.Unmute,
		single: "unmute",
		done: "Unmuted",
		isTimed: false,
		permission: PermissionFlagsBits.ModerateMembers
	},
	masskick: {
		action: InfractionAction.Kick,
		single: "kick",
		done: "Kicked",
		isTimed: false,
		permission: PermissionFlagsBits.KickMembers
	},
	massban: {
		action: InfractionAction.Ban,
		single: "ban",
		done: "Banned",
		isTimed: true,
		permission: PermissionFlagsBits.BanMembers
	},
	massunban: {
		action: InfractionAction.Unban,
		single: "unban",
		done: "Unbanned",
		isTimed: false,
		permission: PermissionFlagsBits.BanMembers
	}
} as const;

/**
 * The name of a mass punishment's command.
 */
export type MassPunishmentName = keyof typeof MASS_PUNISHMENTS;

/**
 * One person on a list, with what their line says.
 */
export interface MassPunishmentEntry {
	readonly userId: Snowflake;
	readonly expiration: string | null;
	readonly reason: string | null;
}

/**
 * Reads a list of people to punish. Each line names one or more people, then, for a punishment
 * that ends, an optional length, then the reason they all share.
 *
 * @param list The list.
 * @param isTimed Whether a line can have a length. Otherwise it's part of the reason.
 * @returns The people in order, or the number of the first line that names nobody.
 */
export function readMassPunishments(
	list: string,
	isTimed: boolean
): { readonly entries: MassPunishmentEntry[] } | { readonly invalidLine: number } {
	const entries: MassPunishmentEntry[] = [];

	for (const [index, line] of list.split("\n").entries()) {
		let rest = line.trim();
		if (!rest) continue;

		// Naming someone twice on one line is a slip; on two lines, they get both reasons.
		const userIds = new Set<Snowflake>();

		for (let match = PERSON.exec(rest); match; match = PERSON.exec(rest)) {
			userIds.add((match[1] ?? match[2])!);
			rest = rest.slice(match[0].length);
		}

		if (!userIds.size) return { invalidLine: index + 1 };

		const word = /^\S*/.exec(rest)![0];
		const expiration =
			isTimed && (PermanentExpirationRegex.test(word) || parseDuration(word) !== null)
				? word
				: null;
		const reason = (expiration ? rest.slice(word.length).trim() : rest) || null;

		for (const userId of userIds) entries.push({ userId, expiration, reason });
	}

	return { entries };
}

/**
 * Refuses a moderator who can't use the command that does the same thing to one person, so a
 * server's limits on `/ban` hold for `/massban` too.
 *
 * @param interaction Who's asking, and where.
 * @param config The server's configuration.
 * @param name The mass punishment's command.
 * @returns The refusal, or null when they can use it.
 */
function findSingleRefusal(
	interaction: { readonly member: Member; readonly channelId: Snowflake | null },
	config: GuildConfig,
	name: MassPunishmentName
): Promise<ResponseRenderResult | null> {
	return findCommandRefusal(interaction, config, MASS_PUNISHMENTS[name].single);
}

/**
 * Punishes everyone on a list. A list that can't be read or is too long punishes nobody; otherwise one person's failure doesn't stop the rest.
 *
 * @param data The command, its list, who ran it and where, and the server's configuration.
 * @returns The summary, or why nothing was done.
 */
export async function runMassPunishment(data: {
	readonly name: MassPunishmentName;
	readonly list: string;
	readonly executor: Member;
	readonly channelId: Snowflake | null;
	readonly config: GuildConfig;
}): Promise<ResponseRenderResult> {
	const { name, list, executor, channelId, config } = data;
	const { action, done, isTimed } = MASS_PUNISHMENTS[name];
	const variables = createExecutorMemberVariables(executor);

	const refusal = await findSingleRefusal({ member: executor, channelId }, config, name);
	if (refusal) return refusal;

	const read = readMassPunishments(list, isTimed);

	if ("invalidLine" in read)
		return config.render("mass_punishment.invalid_line", {
			...variables,
			line_number: read.invalidLine
		});

	const { entries } = read;

	if (!entries.length) return config.render("mass_punishment.targets_required", variables);
	if (entries.length > MASS_PUNISHMENT_LIMIT)
		return config.render("mass_punishment.too_many", {
			...variables,
			target_count: entries.length,
			target_limit: MASS_PUNISHMENT_LIMIT
		});

	// Different people at once, but someone on several lines gets those in order.
	const queues = new Map<Snowflake, Promise<MassPunishmentOutcome>>();
	const outcomes = await Promise.all(
		entries.map(entry => {
			const outcome = (queues.get(entry.userId) ?? Promise.resolve()).then(() =>
				tryPunish(entry, { name, action, executor, config })
			);

			queues.set(entry.userId, outcome);
			return outcome;
		})
	);
	const punished = outcomes.filter(outcome => "infraction" in outcome);
	const failures = outcomes.filter(outcome => "problem" in outcome);

	return config.render("mass_punishment.done", {
		...variables,
		mass_action: action,
		mass_action_done: done,
		target_count: entries.length,
		punished_count: punished.length,
		failed_count: failures.length,
		punished_users: punished.map(({ entry, infraction }) => ({
			id: entry.userId,
			mention: `<@${entry.userId}>`,
			infraction_id: infraction.id,
			reason: infraction.reason,
			expires_timestamp: infraction.expires_at
				? Math.floor(infraction.expires_at.getTime() / 1_000)
				: null
		})),
		failed_users: failures.map(({ entry, problem }) => ({
			id: entry.userId,
			mention: `<@${entry.userId}>`,
			problem
		}))
	});
}

/**
 * What happened to one person on a list: the infraction they got, or why they got none.
 */
type MassPunishmentOutcome =
	| { readonly entry: MassPunishmentEntry; readonly infraction: Infraction }
	| { readonly entry: MassPunishmentEntry; readonly problem: string };

/**
 * Punishes one person on a list, reporting an unexpected error as their problem, so the others are
 * still punished.
 *
 * @param entry Who, and what their line says.
 * @param data The command, its punishment, who's giving it, and the server's configuration.
 * @returns What happened. It never rejects.
 */
async function tryPunish(
	entry: MassPunishmentEntry,
	data: {
		readonly name: MassPunishmentName;
		readonly action: InfractionAction;
		readonly executor: Member;
		readonly config: GuildConfig;
	}
): Promise<MassPunishmentOutcome> {
	try {
		const result = await punish(entry, data);

		if (!result) return { entry, problem: "target_not_found" };
		if (result.infraction) return { entry, infraction: result.infraction };

		return { entry, problem: result.refusal?.split(".")[1] ?? "failed" };
	} catch (error) {
		captureError(error, "Punish one person in a mass punishment.", {
			guildId: data.config.id,
			targetId: entry.userId,
			commandName: data.name
		});
		return { entry, problem: "failed" };
	}
}

/**
 * Punishes one person on a list, as the command for one person does.
 *
 * @param entry Who, and what their line says.
 * @param data The punishment, who's giving it, and the server's configuration.
 * @returns The outcome, or null when there's no such user, or they'd have to be in the server and
 * aren't.
 */
async function punish(
	entry: MassPunishmentEntry,
	data: {
		readonly action: InfractionAction;
		readonly executor: Member;
		readonly config: GuildConfig;
	}
): Promise<PunishmentResult | null> {
	const { userId, expiration, reason } = entry;
	const { action, executor, config } = data;
	const options = { executor, config, reason };
	const ignoreMissing = (error: unknown): null => {
		if (isDiscordNotFoundError(error)) return null;

		throw error;
	};

	if (action === InfractionAction.Unban) {
		const target = await client.fetchUser(userId).catch(ignoreMissing);
		return target && unban({ ...options, target });
	}

	const member = await client.fetchGuildMember(config.id, userId).catch(ignoreMissing);

	if (action === InfractionAction.Ban) {
		const target = member ?? (await client.fetchUser(userId).catch(ignoreMissing));
		return target && ban({ ...options, target, expiration });
	}

	if (!member) return null;
	if (action === InfractionAction.Kick) return kick({ ...options, target: member });
	if (action === InfractionAction.Unmute) return unmute({ ...options, target: member });
	if (action === InfractionAction.Mute) return mute({ ...options, target: member, expiration });

	return warn({ ...options, target: member, expiration });
}

/**
 * A command that punishes several people from a list. As a slash command it opens a form, since
 * slash command options can't hold several lines.
 */
export abstract class MassPunishmentCommand extends Command {
	/**
	 * The mass punishment it gives.
	 */
	private readonly _name: MassPunishmentName;

	/**
	 * Constructs a mass punishment's command.
	 *
	 * @param options Its name, description, and an example list.
	 */
	public constructor(options: {
		readonly name: MassPunishmentName;
		readonly description: string;
		readonly examples: readonly string[];
	}) {
		super({
			...options,
			category: "Moderation",
			acknowledgement: "reply",
			messageUsage: MASS_PUNISHMENTS[options.name].isTimed
				? "<users> [expiration] [reason]"
				: "<users> [reason]"
		});
		this._name = options.name;
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			description: this.description,
			default_member_permissions: MASS_PUNISHMENTS[this._name].permission.toString()
		};
	}

	public async executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const refusal = await findSingleRefusal(interaction, config, this._name);
		if (refusal) return refusal;

		await this.client.createModal(interaction, massPunishmentForm(this._name).toJSON());
		return null;
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult> {
		return runMassPunishment({
			name: this._name,
			list: args.restString() ?? "",
			executor: message.member!,
			channelId: message.channelId,
			config
		});
	}
}

/**
 * Builds the form a mass punishment's slash command opens.
 *
 * @param name The command.
 * @returns The form.
 */
export function massPunishmentForm(name: MassPunishmentName): ModalBuilder {
	const { action, isTimed } = MASS_PUNISHMENTS[name];
	const list = new TextInputBuilder()
		.setCustomId("list")
		.setStyle(TextInputStyle.Paragraph)
		.setRequired(true)
		.setMaxLength(4_000)
		.setPlaceholder(
			isTimed ? "123456789012345678 7d Advertising" : "123456789012345678 Advertising"
		);

	return new ModalBuilder()
		.setCustomId(`${MASS_FORM_PREFIX}${name}`)
		.setTitle(`${action} several people`)
		.addLabelComponents(
			new LabelBuilder()
				.setLabel("One line for each reason")
				.setDescription(
					isTimed
						? `User IDs, then a length if you want one, then the reason. Up to ${MASS_PUNISHMENT_LIMIT} people.`
						: `User IDs, then the reason. Up to ${MASS_PUNISHMENT_LIMIT} people.`
				)
				.setTextInputComponent(list)
		);
}
