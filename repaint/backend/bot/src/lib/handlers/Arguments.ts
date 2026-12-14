import { Snowflake } from "@discordjs/core";
import { GuildChannel, GuildMessage, Member, User } from "@repaint/discord-core";
import { parseRecordId } from "@repaint/database";
import {
	ChannelMentionRegex,
	SnowflakeRegex,
	UserOrMemberMentionRegex
} from "@sapphire/discord-utilities";
import {
	join,
	ArgumentStream,
	WordParameter,
	PrefixedStrategy,
	QuotedParameter
} from "@sapphire/lexure";
import { Result, Option } from "@sapphire/result";
import { PermanentExpirationRegex, parseDuration } from "@repaint/utils";
import { isDiscordNotFoundError } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";

/**
 * Boolean argument values that resolve to true.
 */
const TrueValues: ReadonlySet<string> = new Set([
	"true",
	"yes",
	"y",
	"on",
	"enable",
	"enabled",
	"positive"
]);

/**
 * Boolean argument values that resolve to false.
 */
const FalseValues: ReadonlySet<string> = new Set([
	"false",
	"no",
	"n",
	"off",
	"disable",
	"disabled",
	"negative"
]);

export class Args {
	/**
	 * The message that triggered the command.
	 */
	private readonly _message: GuildMessage;

	/**
	 * The argument stream for parsing the command's arguments.
	 */
	private readonly _stream: ArgumentStream;

	/**
	 * Constructs a new Args instance.
	 *
	 * @param message The message that triggered the command.
	 * @param stream The argument stream for parsing the command's arguments.
	 * @returns A new Args instance.
	 */
	public constructor(message: GuildMessage, stream: ArgumentStream) {
		this._message = message;
		this._stream = stream;
	}

	/**
	 * Whether all the arguments have been consumed.
	 */
	public get finished(): boolean {
		return this._stream.finished;
	}

	/**
	 * Attempts to retrieve a member from the argument stream.
	 *
	 * @param fallbackId The user to look up when the next argument names no one, such as the author
	 * of the message a command replies to.
	 * @returns A promise that resolves to the member if found, or null if not found or if the stream is finished.
	 * @throws The REST error when Discord fails to resolve a syntactically valid member for a reason other than not found.
	 */
	public async getMember(fallbackId?: Snowflake): Promise<Member | null> {
		const memberId = this._nextEntityId() ?? fallbackId;
		if (!memberId) return null;

		try {
			return await client.fetchGuildMember(this._message.guildId, memberId);
		} catch (error) {
			if (isDiscordNotFoundError(error)) return null;

			throw error;
		}
	}

	/**
	 * Retrieves the next user from the argument stream, as their guild member when they're in the
	 * guild.
	 *
	 * @remarks Commands that work on anyone, such as banning someone before they join, use this
	 * instead of {@link getMember}, which fails for users outside the guild.
	 * @param fallbackId The user to look up when the next argument names no one.
	 * @returns A promise that resolves to the member, the user when they aren't in the guild, or null
	 * if no such user exists or the stream is finished.
	 * @throws The REST error when Discord fails for a reason other than not found.
	 */
	public async getMemberOrUser(fallbackId?: Snowflake): Promise<Member | User | null> {
		const userId = this._nextEntityId() ?? fallbackId;
		if (!userId) return null;

		try {
			return await client.fetchGuildMember(this._message.guildId, userId);
		} catch (error) {
			if (!isDiscordNotFoundError(error)) throw error;
		}

		try {
			return await client.fetchUser(userId);
		} catch (error) {
			if (isDiscordNotFoundError(error)) return null;

			throw error;
		}
	}

	/**
	 * Attempts to retrieve a user from the argument stream.
	 *
	 * @returns A promise that resolves to the user if found, or null if not found or if the stream is finished.
	 * @throws The REST error when Discord fails to resolve a syntactically valid user for a reason other than not found.
	 */
	public async getUser(): Promise<User | null> {
		const userId = this._nextEntityId();
		if (!userId) return null;

		try {
			return await client.fetchUser(userId);
		} catch (error) {
			if (isDiscordNotFoundError(error)) return null;

			throw error;
		}
	}

	/**
	 * Resolves the next channel mention or ID within the invoking guild.
	 *
	 * @remarks Invalid syntax is not consumed. Valid IDs use Client's cache-first lookup.
	 * Channels outside the invoking guild are rejected.
	 * @returns The guild channel, or null when missing, invalid, or not found.
	 * @throws REST errors other than a missing channel.
	 */
	public async getChannel(): Promise<GuildChannel | null> {
		const channelId = this._nextEntityId(ChannelMentionRegex);
		if (!channelId) return null;

		try {
			const channel = await client.fetchChannel(channelId);
			return channel.isGuildBased() && channel.guildId === this._message.guildId
				? channel
				: null;
		} catch (error) {
			if (isDiscordNotFoundError(error)) return null;

			throw error;
		}
	}

	/**
	 * Attempts to retrieve a string from the argument stream.
	 *
	 * @returns The string if found, or null if not found or if the stream is finished.
	 */
	public getString(): string | null {
		return this._stream.single().unwrapOr(null);
	}

	/**
	 * Attempts to retrieve a duration from the argument stream.
	 *
	 * @remarks Invalid duration strings are not consumed, allowing them to be parsed as another argument.
	 *
	 * @param relative Whether to allow relative durations (e.g., `+1h`, `-30m`) to be parsed. Relative durations are normalized to absolute durations.
	 * @returns The original duration string, or null if the next argument is not a duration.
	 */
	public getDuration(relative = false): string | null {
		return this._stream
			.singleParse(value => {
				const normalized = value.trim();
				const duration =
					relative && /^[+-]/.test(normalized) ? normalized.slice(1) : normalized;

				const valid =
					PermanentExpirationRegex.test(normalized) ||
					parseDuration(duration) !== null;

				return valid ? Result.ok(value) : Result.err(value);
			})
			.unwrapOr(null);
	}

	/**
	 * Attempts to retrieve the rest of the argument stream as a single string.
	 *
	 * @returns The concatenated string of the remaining arguments, or null if the stream is finished.
	 */
	public restString(): string | null {
		if (this.finished) return null;

		return join(this._stream.many().unwrapOr<WordParameter[]>([]));
	}

	/**
	 * Attempts to retrieve a number from the argument stream.
	 *
	 * @returns The number if found, or null if not found, if the stream is finished, or if the parameter is not a valid number.
	 */
	public getNumber(): number | null {
		return this._stream
			.singleParse(parameter => {
				const value = Number(parameter);
				return Number.isFinite(value) ? Result.ok(value) : Result.err(parameter);
			})
			.unwrapOr(null);
	}

	/**
	 * Attempts to retrieve a record ID, such as an infraction's, with or without its `#`, from the
	 * argument stream.
	 *
	 * @returns The ID, or null if the stream is finished or the next argument isn't one, which
	 * is then left for another argument.
	 */
	public getId(): number | null {
		return this._stream
			.singleParse(parameter => {
				const id = parseRecordId(parameter);
				return id === null ? Result.err(parameter) : Result.ok(id);
			})
			.unwrapOr(null);
	}

	/**
	 * Attempts to retrieve a boolean from the argument stream.
	 *
	 * @returns The boolean if found, or null if not found, if the stream is finished, or if the parameter is not a valid boolean representation.
	 */
	public getBoolean(): boolean | null {
		return this._stream
			.singleParse(parameter => {
				const normalized = parameter.toLowerCase();

				if (TrueValues.has(normalized)) return Result.ok(true);
				if (FalseValues.has(normalized)) return Result.ok(false);

				return Result.err(parameter);
			})
			.unwrapOr(null);
	}

	/**
	 * Takes the next argument only when it parses, leaving it for later arguments otherwise.
	 *
	 * @param parse Converts the argument, returning null when it does not fit.
	 * @returns The parsed value, or null when the next argument does not fit or none is left.
	 */
	public getParsed<T>(parse: (value: string) => T | null): T | null {
		return this._stream
			.singleParse(parameter => {
				const value = parse(parameter);
				return value === null ? Result.err(parameter) : Result.ok(value);
			})
			.unwrapOr(null);
	}

	/**
	 * Attempts to retrieve an option value from the argument stream based on the provided keys.
	 *
	 * @param keys The name(s) of the option.
	 * @returns The value of the option if found, or null if not found or if the stream is finished.
	 */
	public getOption(...keys: readonly string[]): string | null {
		return this._stream.option(...keys).unwrapOr(null);
	}

	/**
	 * Gets every value of an option, such as each user after `-u @a @b`.
	 *
	 * @param keys The name(s) of the option.
	 * @returns The values in the order given, or an empty array when the option wasn't used.
	 */
	public getOptions(...keys: readonly string[]): string[] {
		return [...this._stream.options(...keys).unwrapOr([])];
	}

	/**
	 * Checks whether any of the provided flags are present.
	 *
	 * @param keys The name(s) of the flag.
	 * @returns `true` if the flag is present, otherwise `false`.
	 */
	public hasFlag(...keys: readonly string[]): boolean {
		return this._stream.flag(...keys);
	}

	/**
	 * Parses a user mention or raw Discord snowflake without performing a REST request.
	 *
	 * @param value The user argument to parse.
	 * @returns The Discord user ID, or null when the value is invalid.
	 */
	public static parseUserId(value: string): Snowflake | null {
		const match = UserOrMemberMentionRegex.exec(value) ?? SnowflakeRegex.exec(value);
		return match?.[1] ?? null;
	}

	/**
	 * Parses a channel mention or raw snowflake without a REST request.
	 *
	 * @param value - The channel option supplied by the caller.
	 * @returns The channel ID, or null when its syntax is invalid.
	 */
	public static parseChannelId(value: string): Snowflake | null {
		const match = ChannelMentionRegex.exec(value) ?? SnowflakeRegex.exec(value);
		return match?.[1] ?? null;
	}

	/**
	 * Retrieves and validates the next mention or snowflake argument.
	 *
	 * @param mentionRegex The Sapphire mention pattern for the entity being resolved.
	 * @returns The entity ID, or null without consuming an invalid argument.
	 */
	private _nextEntityId(mentionRegex: RegExp = UserOrMemberMentionRegex): Snowflake | null {
		return this._stream
			.singleParse(parameter => {
				const match = mentionRegex.exec(parameter) ?? SnowflakeRegex.exec(parameter);
				const id = match?.[1];
				return id ? Result.ok(id) : Result.err(parameter);
			})
			.unwrapOr(null);
	}
}

type CommandParameter = QuotedParameter | WordParameter;

export class FlagOptionStrategy extends PrefixedStrategy {
	/**
	 * The flags that the strategy will parse.
	 */
	public readonly flags: readonly string[] | true;

	/**
	 * The options that the strategy will parse.
	 */
	public readonly options: readonly string[] | true;

	/**
	 * The allowed flag names, or null when every flag is allowed.
	 */
	private readonly _flagKeys: ReadonlySet<string> | null;

	/**
	 * The allowed option names, or null when every option is allowed.
	 */
	private readonly _optionKeys: ReadonlySet<string> | null;

	/**
	 * Options that take every following argument their check accepts, by key.
	 */
	private readonly _repeatable: ReadonlyMap<string, (value: string) => boolean>;

	/**
	 * Constructs a new FlagStrategy instance.
	 *
	 * @param options The options for the flag strategy.
	 * @returns A new FlagStrategy instance.
	 */
	public constructor({
		flags,
		options,
		repeatable = new Map(),
		prefixes = ["--", "-", "—"],
		separators = ["=", ":"]
	}: FlagStrategyOptions = {}) {
		super(prefixes, separators);

		this._repeatable = repeatable;
		this.flags = flags || [];
		this.options = options || [];
		this._flagKeys = this.flags === true ? null : new Set(this.flags);
		this._optionKeys = this.options === true ? null : new Set(this.options);
	}

	/**
	 * Checks if the provided flag string matches an allowed flag.
	 *
	 * @param s The flag string to match.
	 * @returns An `Option<string>` containing the matched flag if allowed, or `Option.none` if not.
	 */
	public matchFlag(s: string): Option<string> {
		const result = super.matchFlag(s);
		return result.isSomeAnd(value => this._allowedFlag(value)) ? result : Option.none;
	}

	/**
	 * Attempts to match the given string to an option.
	 * Returns the option if its key is allowed, otherwise returns none.
	 *
	 * @param s The input string to match against available options.
	 * @returns An Option containing the matched key-value pair if allowed, or none.
	 */
	public matchOption(s: string): Option<readonly [key: string, value: string]> {
		const result = super.matchOption(s);
		return result.isSomeAnd(option => this._allowedOption(option[0])) ? result : Option.none;
	}

	/**
	 * Joins registered options with values supplied as the following argument.
	 *
	 * A repeatable option takes every following argument its check accepts, each becoming its own
	 * value of that option.
	 *
	 * @example `--action Warn` is normalized to `--action=Warn` before parsing.
	 * @example `-u @a @b 50` is normalized to `-u=@a -u=@b 50` when `-u` accepts mentions.
	 * @param parameters The tokenized command parameters.
	 * @returns Parameters compatible with Lexure's prefixed option parser.
	 */
	public normalize(parameters: Iterable<CommandParameter>): CommandParameter[] {
		const input = Array.from(parameters);
		const output: CommandParameter[] = [];

		for (let index = 0; index < input.length; index++) {
			const parameter = input[index]!;
			const key = this._matchOptionKey(parameter.value);
			const value = input[index + 1];

			if (!key || !value || this._isRegisteredArgument(value.value)) {
				output.push(parameter);
				continue;
			}

			const accepts = this._repeatable.get(key);

			if (accepts) {
				let next = input[index + 1];
				let taken = 0;

				while (next && !this._isRegisteredArgument(next.value) && accepts(next.value)) {
					output.push(
						new WordParameter(
							taken === 0 ? parameter.separators : next.separators,
							{
								value: `${parameter.value}=${next.value}`
							}
						)
					);
					taken++;
					index++;
					next = input[index + 1];
				}

				if (taken === 0) output.push(parameter);
				continue;
			}

			output.push(
				new WordParameter(parameter.separators, {
					value: `${parameter.value}=${value.value}`
				})
			);
			index++;
		}

		return output;
	}

	/**
	 * Checks if the provided flag string is included in the allowed flags.
	 *
	 * @param s The flag string to check.
	 * @returns `true` if the flag is allowed, otherwise `false`.
	 */
	private _allowedFlag(s: string): boolean {
		return this._flagKeys === null || this._flagKeys.has(s);
	}

	/**
	 * Checks if the provided string is included in the allowed options.
	 *
	 * @param s The string to check against the allowed options.
	 * @returns `true` if the string is an allowed option, otherwise `false`.
	 */
	private _allowedOption(s: string): boolean {
		return this._optionKeys === null || this._optionKeys.has(s);
	}

	/**
	 * Matches an option name without requiring an inline value.
	 *
	 * @param value The argument to inspect.
	 * @returns The registered option key, or null when the argument is not an option.
	 */
	private _matchOptionKey(value: string): string | null {
		const prefix = this.prefixes.find(prefix => value.startsWith(prefix));
		if (!prefix) return null;

		const key = value.slice(prefix.length);
		return key && this._allowedOption(key) ? key : null;
	}

	/**
	 * Checks whether an argument starts another registered flag or option.
	 *
	 * @param value The argument to inspect.
	 * @returns Whether the argument must remain independent.
	 */
	private _isRegisteredArgument(value: string): boolean {
		return (
			this.matchFlag(value).isSome() ||
			this.matchOption(value).isSome() ||
			this._matchOptionKey(value) !== null
		);
	}
}

/**
 * Configuration for a prefixed flag and option strategy.
 */
interface FlagStrategyOptions {
	/**
	 * The flag names to accept, or true to accept every flag.
	 */
	flags?: readonly string[] | boolean;

	/**
	 * The option names to accept, or true to accept every option.
	 */
	options?: readonly string[] | boolean;

	/**
	 * Options that take every following argument their check accepts, by key.
	 */
	repeatable?: ReadonlyMap<string, (value: string) => boolean>;

	/**
	 * The prefixes that identify flags and options.
	 */
	prefixes?: string[];

	/**
	 * The separators that divide option names from their values.
	 */
	separators?: string[];
}
