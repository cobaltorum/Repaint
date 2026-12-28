import fs from "node:fs";
import { RESTPostAPIApplicationCommandsJSONBody } from "@discordjs/core";
import { RawFile } from "@discordjs/rest";
import { ResponseReadyResult, ResponseRenderResult } from "@repaint/responses";
import { ApplicationCommandInteraction, GuildMessage } from "@repaint/discord-core";
import { ArgumentStream, Lexer, Parser } from "@sapphire/lexure";
import { client } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args, FlagOptionStrategy } from "@handlers/Arguments.js";
import { captureError } from "@lib/Utils.js";

/**
 * A base class identifying a dynamically loaded handler.
 */
type HandlerBase<Handler> = abstract new (...args: never[]) => Handler;

/**
 * Discovers compiled handlers in deterministic order and constructs each default export.
 *
 * @param directory - The compiled handler directory, including nested feature directories.
 * @param base - The base class every discovered handler must extend.
 * @returns The validated handler instances in discovery order.
 * @throws Error - If a module has no valid handler default export or construction fails.
 */
export async function loadHandlers<Handler>(
	directory: URL,
	base: HandlerBase<Handler>
): Promise<Handler[]> {
	const handlers: Handler[] = [];

	for (const file of discover(directory)) {
		// bun-ignore TS100064 every handler file is an entry point of the executable
		const candidate: unknown = (await import(file.href)).default;

		if (typeof candidate !== "function" || !(candidate.prototype instanceof base)) {
			throw new Error(
				`Handler module "${file.href}" must default-export a ${base.name} subclass.`
			);
		}

		const handler: unknown = Reflect.construct(candidate, []);
		if (!(handler instanceof base)) {
			throw new Error(`Handler module "${file.href}" constructed an invalid instance.`);
		}

		handlers.push(handler);
	}

	return handlers;
}

/**
 * Collects executable handler modules while excluding barrels and test modules.
 */
function discover(directory: URL): URL[] {
	return fs
		.readdirSync(directory, { withFileTypes: true })
		.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
		.flatMap(entry => {
			const file = new URL(encodeURIComponent(entry.name), directory);
			if (entry.isDirectory()) return discover(new URL(`${file.href}/`));
			if (!entry.isFile() || !entry.name.endsWith(".js")) return [];
			if (entry.name === "index.js" || /\.(test|spec)\.js$/.test(entry.name)) return [];

			return [file];
		});
}

export abstract class Command {
	/**
	 * The stateless lexer shared by every command invocation.
	 */
	private static readonly _lexer = new Lexer({ quotes: [] });

	/**
	 * The stateless argument strategy shared by commands without flags or options.
	 */
	private static readonly _defaultStrategy = new FlagOptionStrategy();

	/**
	 * The client that owns this command.
	 */
	public readonly client = client;

	/**
	 * The name of the command.
	 */
	public readonly name: string;

	/**
	 * The built-in aliases used when a guild has not configured replacements.
	 */
	public readonly defaultAliases: readonly string[];

	/**
	 * The description of the command.
	 */
	public readonly description: string;

	/**
	 * The category used to group this command in the help list.
	 */
	public readonly category: string;

	/**
	 * Example argument strings shown by help, without a command name or prefix.
	 */
	public readonly examples: readonly string[];

	/**
	 * The message options whose names must be shown with a flag prefix in help.
	 */
	public readonly flags: readonly CommandFlagOption[];

	/**
	 * What follows the name of a message command whose arguments aren't its slash command's
	 * options, as usage shows it.
	 */
	public readonly messageUsage: string | null;

	/**
	 * How the manager should acknowledge an interaction before or after execution.
	 */
	public readonly acknowledgement: InteractionAcknowledgement;

	/**
	 * Whether only developers can run this command. Developer commands are message commands that
	 * stay out of help, the dashboard, and server configuration, and reply without configurable
	 * responses.
	 */
	public readonly isDeveloper: boolean;

	/**
	 * The cached application command registration body.
	 */
	private _applicationCommandData: RESTPostAPIApplicationCommandsJSONBody | null | undefined;

	/**
	 * The strategy to use for the parser.
	 */
	private readonly _strategy: FlagOptionStrategy;

	/**
	 * Constructs a new Command instance.
	 *
	 * @param options The options for the command.
	 * @returns A new Command instance.
	 */
	public constructor(options: CommandOptions) {
		this.name = options.name;
		this.defaultAliases = options.defaultAliases ?? [];
		this.description = options.description;
		this.category = options.category ?? "Utility";
		this.examples = options.examples ?? [""];
		this.flags = options.flags ?? [];
		this.messageUsage = options.messageUsage ?? null;
		this.acknowledgement = options.acknowledgement ?? "defer";
		this.isDeveloper = options.isDeveloper ?? false;

		this._strategy = options.flags?.length
			? new FlagOptionStrategy(Command._getStrategyOptions(options.flags))
			: Command._defaultStrategy;
	}

	/**
	 * Registers the application command with Discord.
	 *
	 * @remarks Must be implemented by subclasses to register the command with Discord.
	 * @returns The JSON body for the application command registration.
	 */
	public registerApplicationCommand?(): RESTPostAPIApplicationCommandsJSONBody;

	/**
	 * Gets the application command registration body without rebuilding it for every lookup.
	 *
	 * @returns The cached registration body, or null when this is only a message command.
	 */
	public get applicationCommand(): RESTPostAPIApplicationCommandsJSONBody | null {
		if (this._applicationCommandData !== undefined) return this._applicationCommandData;

		this._applicationCommandData = this.registerApplicationCommand?.() ?? null;
		return this._applicationCommandData;
	}

	/**
	 * Executes a command triggered by an interaction.
	 *
	 * @remarks Must be implemented by subclasses to define the command's behavior when executed.
	 * @param interaction The interaction that triggered the command.
	 * @param config The guild configuration for the guild where the command was executed.
	 * @returns The rendered response for the manager to deliver.
	 */
	public executeInteraction?(
		interaction: ApplicationCommandInteraction<"guild">,
		config: GuildConfig
	): CommandExecutionResult;

	/**
	 * Executes a command triggered by a message.
	 *
	 * @remarks Must be implemented by subclasses to define the command's behavior when executed.
	 * @param message The message that triggered the command.
	 * @param args The arguments passed to the command.
	 * @param config The guild configuration for the guild where the command was executed.
	 * @returns The rendered response for the manager to deliver.
	 */
	public executeMessage?(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): CommandExecutionResult;

	/**
	 * Constructs an `Args` instance for the given message and parameters.
	 *
	 * @param message The message that triggered the command.
	 * @param parameters The parameters passed to the command.
	 * @returns An `Args` instance for parsing the command's arguments.
	 */
	public constructArgumentParser(message: GuildMessage, parameters: string): Args {
		const parser = new Parser(this._strategy);
		const normalized = this._strategy.normalize(Command._lexer.run(parameters));
		const stream = new ArgumentStream(parser.run(normalized));
		return new Args(message, stream);
	}

	/**
	 * Parses the flags array passed to the command and returns the flags and options.
	 *
	 * @param flags The flags to parse.
	 * @returns An object containing the flags and options.
	 */
	private static _getStrategyOptions(flags: CommandFlagOption[]): {
		flags: string[];
		options: string[];
		repeatable: Map<string, (value: string) => boolean>;
	} {
		const strategy = {
			flags: [] as string[],
			options: [] as string[],
			repeatable: new Map<string, (value: string) => boolean>()
		};

		for (const flag of flags) {
			(flag.parseValue ? strategy.options : strategy.flags).push(...flag.keys);

			if (flag.parseValue && flag.acceptsValue) {
				for (const key of flag.keys) strategy.repeatable.set(key, flag.acceptsValue);
			}
		}

		return strategy;
	}
}

/**
 * Options shared by every command.
 */
export interface CommandOptions {
	/**
	 * The name of the command.
	 */
	name: string;
	/**
	 * The built-in aliases used when a guild has not configured replacements.
	 */
	defaultAliases?: readonly string[];
	/**
	 * The description of the command.
	 */
	description: string;

	/**
	 * The help category. Commands without one appear under Utility.
	 */
	category?: string;

	/**
	 * Example arguments for help. Omit the command name and prefix.
	 */
	examples?: readonly string[];

	/**
	 * The flags for the command.
	 */
	flags?: CommandFlagOption[];

	/**
	 * What follows a message command's name in usage, when its slash command's options don't say.
	 */
	messageUsage?: string;

	/**
	 * How interaction invocations should be acknowledged.
	 */
	acknowledgement?: InteractionAcknowledgement;

	/**
	 * Whether only developers can run the command. Developer commands must be message commands.
	 */
	isDeveloper?: boolean;
}

/**
 * How the command manager acknowledges an interaction invocation.
 */
export type InteractionAcknowledgement = "defer" | "reply";

/**
 * A rendered command response, with any files to upload alongside it.
 */
export type CommandResponse = ResponseRenderResult & {
	/**
	 * Files attached to the response when it's delivered.
	 */
	readonly files?: readonly RawFile[];

	/**
	 * A second response sent after this one, for something that finishes later. Null sends nothing.
	 */
	readonly followUp?: Promise<ResponseRenderResult | null>;
};

/**
 * Sends a response's follow-up once it's ready.
 *
 * @param response The response it follows.
 * @param config The server's configuration.
 * @param send Sends the follow-up's message.
 */
export async function sendFollowUp(
	response: CommandResponse,
	config: GuildConfig,
	send: (body: ResponseReadyResult["body"]) => Promise<unknown>
): Promise<void> {
	try {
		const followUp = await response.followUp;

		if (followUp?.status === "ready") await send(followUp.body);
	} catch (error) {
		captureError(error, "Send a command's second response.", { guildId: config.id });
	}
}

/**
 * A rendered command response, or null when the command acknowledged the interaction directly.
 */
export type CommandExecutionResult = CommandResponse | null | Promise<CommandResponse | null>;

/**
 * Options for a command flag or option.
 */
export interface CommandFlagOption {
	/**
	 * The keys the parser will parse.
	 */
	keys: string[];
	/**
	 * Whether the parser should parse a value for this flag.
	 */
	parseValue: boolean;
	/**
	 * Makes the option take every following argument this accepts, instead of one, so
	 * `-u @first @second` gives two values. It stops at the first argument it doesn't accept,
	 * which stays a normal argument. Read the values with `Args.getOptions`.
	 */
	acceptsValue?: (value: string) => boolean;
}
