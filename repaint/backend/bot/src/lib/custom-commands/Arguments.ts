import { Snowflake } from "@discordjs/core";
import { ChannelMentionRegex, RoleMentionRegex, SnowflakeRegex } from "@sapphire/discord-utilities";
import { CustomCommandArgument } from "@repaint/config";
import { createMemberVariablesWithPrefix, createUserVariablesWithPrefix } from "@repaint/responses";
import { PermanentExpirationRegex, parseDuration } from "@repaint/utils";
import { ChatInputCommandInteraction, GuildMessage, Member, User } from "@repaint/discord-core";
import { isDiscordNotFoundError, getKnownChannelName } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";
import { Args } from "@handlers/Arguments.js";

/**
 * Why an argument could not be read.
 */
export interface ArgumentProblem {
	/** The argument. */
	readonly argument: CustomCommandArgument;

	/** Whether it was left out or had an unusable value. */
	readonly kind: "missing" | "invalid";

	/** What is wrong with the value, in plain words. */
	readonly message: string;
}

/**
 * The variables the arguments provide, or the first problem found.
 */
export type ArgumentResult =
	{ readonly values: Record<string, unknown> } | { readonly problem: ArgumentProblem };

/**
 * Boolean words accepted for named boolean options with a value.
 */
const BooleanWords: Readonly<Record<string, boolean>> = {
	true: true,
	yes: true,
	on: true,
	y: true,
	false: false,
	no: false,
	off: false,
	n: false
};

/**
 * A value read from the input before it is resolved against Discord.
 */
type RawValue = string | number | boolean | User | Member | { id: Snowflake; name: string | null };

/**
 * Reads arguments from a slash command's options.
 *
 * @param args The command's arguments.
 * @param interaction The interaction that ran the command.
 * @returns The argument variables, or the first problem.
 */
export async function readInteractionArguments(
	args: readonly CustomCommandArgument[],
	interaction: ChatInputCommandInteraction<"guild">
): Promise<ArgumentResult> {
	const raw = new Map<string, RawValue | null>();
	const options = interaction.options;

	for (const argument of args) {
		const { name } = argument;

		switch (argument.type) {
			case "integer":
				raw.set(name, options.getInteger(name));
				break;
			case "number":
				raw.set(name, options.getNumber(name));
				break;
			case "boolean":
				raw.set(name, options.getBoolean(name));
				break;
			case "user":
				raw.set(name, options.getUser(name));
				break;
			case "member": {
				const member = options.getMember(name);
				// A user who isn't in the server is invalid rather than missing.
				if (!member && options.getUser(name))
					return invalid(argument, "That user isn't in this server.");
				raw.set(name, member);
				break;
			}
			case "channel":
				raw.set(name, options.getChannel(name));
				break;
			case "role":
				raw.set(name, options.getRole(name));
				break;
			default:
				raw.set(name, options.getString(name));
		}
	}

	return finish(args, raw);
}

/**
 * Reads arguments from a message command, by position and by name.
 *
 * @param args The command's arguments.
 * @param input The parsed message input.
 * @param message The message that ran the command.
 * @returns The argument variables, or the first problem.
 */
export async function readMessageArguments(
	args: readonly CustomCommandArgument[],
	input: Args,
	message: GuildMessage
): Promise<ArgumentResult> {
	const raw = new Map<string, RawValue | null>();

	// Named arguments first, so their values are not read as positional ones.
	for (const argument of args.filter(candidate => candidate.flag)) {
		const keys = argument.short ? [argument.name, argument.short] : [argument.name];

		if (argument.type === "boolean" && input.hasFlag(...keys)) {
			raw.set(argument.name, true);
			continue;
		}

		const value = input.getOption(...keys);
		if (value === null) continue;

		const resolved = await resolveText(argument, value, message.guildId);
		if (resolved === null) return invalid(argument, describeInvalid(argument));
		raw.set(argument.name, resolved);
	}

	for (const argument of args.filter(candidate => !candidate.flag)) {
		if (argument.type === "text") {
			raw.set(argument.name, input.restString());
			continue;
		}

		const token = input.getParsed(value => (fitsSyntax(argument, value) ? value : null));
		if (token === null) {
			// An optional argument that doesn't fit is skipped; the token may belong to the next one.
			if (argument.required && !input.finished)
				return invalid(argument, describeInvalid(argument));
			continue;
		}

		const resolved = await resolveText(argument, token, message.guildId);
		if (resolved === null) return invalid(argument, describeNotFound(argument));
		raw.set(argument.name, resolved);
	}

	return finish(args, raw);
}

/**
 * Applies defaults, checks requirements and limits, and builds the argument variables.
 */
function finish(
	args: readonly CustomCommandArgument[],
	raw: ReadonlyMap<string, RawValue | null>
): ArgumentResult {
	const values: Record<string, unknown> = {};

	for (const argument of args) {
		const value = raw.get(argument.name) ?? argument.default;

		if (value === null || value === undefined || value === "") {
			if (argument.required)
				return {
					problem: {
						argument,
						kind: "missing",
						message: "This argument is required."
					}
				};

			Object.assign(values, emptyVariables(argument));
			continue;
		}

		const problem = checkLimits(argument, value);
		if (problem) return invalid(argument, problem);

		Object.assign(values, createVariables(argument, value));
	}

	return { values };
}

/**
 * Builds an argument's variables from its value.
 */
function createVariables(
	argument: CustomCommandArgument,
	value: RawValue
): Record<string, unknown> {
	const name = `args.${argument.name}`;

	switch (argument.type) {
		case "user":
			return {
				[name]: (value as User).id,
				...createUserVariablesWithPrefix(`${name}.`, value as User)
			};

		case "member":
			return {
				[name]: (value as Member).id,
				...createMemberVariablesWithPrefix(`${name}.`, value as Member)
			};

		case "channel":
		case "role": {
			const entity = value as { id: Snowflake; name: string | null };
			const mention = argument.type === "role" ? `<@&${entity.id}>` : `<#${entity.id}>`;

			return {
				[name]: entity.id,
				[`${name}.name`]: entity.name ?? "",
				[`${name}.mention`]: mention
			};
		}

		case "duration": {
			const text = String(value);
			return {
				[name]: text,
				[`${name}.ms`]: PermanentExpirationRegex.test(text) ? null : parseDuration(text)
			};
		}

		case "choice": {
			const choice = argument.choices.find(candidate => candidate.value === value);
			return { [name]: String(value), [`${name}.name`]: choice?.name ?? String(value) };
		}

		default:
			return { [name]: value };
	}
}

/**
 * Builds the empty variables of an optional argument that was left out.
 */
function emptyVariables(argument: CustomCommandArgument): Record<string, unknown> {
	if (argument.type === "boolean") return { [`args.${argument.name}`]: false };

	// Detail variables are filled with null by the renderer when they are read.
	return { [`args.${argument.name}`]: null };
}

/**
 * Checks an argument's minimum, maximum, and type-specific rules.
 *
 * @returns A description of the problem, or null when the value is fine.
 */
function checkLimits(argument: CustomCommandArgument, value: RawValue): string | null {
	const { min, max } = argument;

	if (argument.type === "integer" && !Number.isInteger(value)) return "Use a whole number.";

	if (typeof value === "number") {
		if (min !== null && value < min) return `Use a number of at least ${min}.`;
		if (max !== null && value > max) return `Use a number of at most ${max}.`;
	}

	if (typeof value === "string" && (argument.type === "string" || argument.type === "text")) {
		if (min !== null && value.length < min) return `Use at least ${min} characters.`;
		if (max !== null && value.length > max) return `Use at most ${max} characters.`;
	}

	if (argument.type === "duration" && !isDuration(String(value)))
		return "Use a duration such as 10m, 2h, or 7d.";

	if (argument.type === "choice" && !argument.choices.some(choice => choice.value === value))
		return `Choose one of: ${argument.choices.map(choice => choice.value).join(", ")}.`;

	return null;
}

/**
 * Checks whether a message token has the right shape for an argument, without any lookup.
 */
function fitsSyntax(argument: CustomCommandArgument, value: string): boolean {
	switch (argument.type) {
		case "integer":
		case "number":
			return Number.isFinite(Number(value));
		case "boolean":
			return Object.hasOwn(BooleanWords, value.toLowerCase());
		case "user":
		case "member":
			return Args.parseUserId(value) !== null;
		case "channel":
			return (ChannelMentionRegex.exec(value) ?? SnowflakeRegex.exec(value)) !== null;
		case "role":
			return (RoleMentionRegex.exec(value) ?? SnowflakeRegex.exec(value)) !== null;
		case "duration":
			return isDuration(value);
		case "choice":
			return findChoice(argument, value) !== null;
		default:
			return true;
	}
}

/**
 * Resolves message text to an argument value, looking up users, members, channels, and roles.
 *
 * @returns The value, or null when it can't be used.
 */
async function resolveText(
	argument: CustomCommandArgument,
	value: string,
	guildId: Snowflake
): Promise<RawValue | null> {
	if (!fitsSyntax(argument, value)) return null;

	switch (argument.type) {
		case "integer":
		case "number":
			return Number(value);
		case "boolean":
			return BooleanWords[value.toLowerCase()]!;
		case "choice":
			return findChoice(argument, value);
		case "user":
			return notFoundAsNull(() => client.fetchUser(Args.parseUserId(value)!));
		case "member":
			return notFoundAsNull(() =>
				client.fetchGuildMember(guildId, Args.parseUserId(value)!)
			);
		case "channel": {
			const id = (ChannelMentionRegex.exec(value) ?? SnowflakeRegex.exec(value))![1]!;
			const channel = await notFoundAsNull(() => client.fetchChannel(id));

			return channel?.isGuildBased() && channel.guildId === guildId
				? { id: channel.id, name: getKnownChannelName(channel) ?? channel.id }
				: null;
		}
		case "role": {
			const id = (RoleMentionRegex.exec(value) ?? SnowflakeRegex.exec(value))![1]!;
			const role = await notFoundAsNull(() => client.fetchGuildRole(guildId, id));

			return role ? { id: role.id, name: role.name } : null;
		}
		default:
			return value;
	}
}

/**
 * Finds the choice matching a value or a name, ignoring case.
 */
function findChoice(argument: CustomCommandArgument, value: string): string | null {
	const lower = value.toLowerCase();
	const choice = argument.choices.find(
		candidate =>
			candidate.value.toLowerCase() === lower || candidate.name.toLowerCase() === lower
	);

	return choice?.value ?? null;
}

/**
 * Checks for a positive duration or a permanent keyword.
 */
function isDuration(value: string): boolean {
	return PermanentExpirationRegex.test(value) || (parseDuration(value) ?? 0) > 0;
}

/**
 * Runs a lookup, treating Discord's not-found error as no result.
 */
async function notFoundAsNull<T>(lookup: () => Promise<T>): Promise<T | null> {
	try {
		return await lookup();
	} catch (error) {
		if (isDiscordNotFoundError(error)) return null;
		throw error;
	}
}

/**
 * Explains a value of the wrong shape.
 */
function describeInvalid(argument: CustomCommandArgument): string {
	const expectations: Record<CustomCommandArgument["type"], string> = {
		string: "Enter a value.",
		text: "Enter some text.",
		integer: "Enter a whole number.",
		number: "Enter a number.",
		boolean: "Enter yes or no.",
		user: "Mention a user or enter their ID.",
		member: "Mention a member or enter their ID.",
		channel: "Mention a channel or enter its ID.",
		role: "Mention a role or enter its ID.",
		duration: "Enter a duration such as 10m, 2h, or 7d.",
		choice: `Choose one of: ${argument.choices.map(choice => choice.value).join(", ")}.`
	};

	return expectations[argument.type];
}

/**
 * Explains a well-formed value that Discord could not find.
 */
function describeNotFound(argument: CustomCommandArgument): string {
	switch (argument.type) {
		case "member":
			return "That member isn't in this server.";
		case "user":
			return "That user doesn't exist.";
		case "channel":
			return "That channel isn't in this server.";
		case "role":
			return "That role isn't in this server.";
		default:
			return describeInvalid(argument);
	}
}

/**
 * Creates an invalid-value problem.
 */
function invalid(argument: CustomCommandArgument, message: string): ArgumentResult {
	return { problem: { argument, kind: "invalid", message } };
}
