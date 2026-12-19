import {
	ApplicationCommandOptionType,
	type APIApplicationCommandInteractionDataOption,
	type Snowflake
} from "@discordjs/core";
import type { Member, Role } from "../guilds/index.js";
import type { Attachment, ResolvedChannel } from "../messages/index.js";
import type { User } from "../users/index.js";
import type { InteractionResolvedData } from "./Interactions.js";

/**
 * Selects a nullable or non-null result from a resolver's required flag.
 */
export type RequiredIf<Required extends boolean, Value> = Required extends true
	? Value
	: Value | null;

/**
 * Resolves chat-input options after hoisting the selected subcommand branch.
 */
export class ChatInputInteractionOptionResolver {
	/**
	 * The original top-level options.
	 */
	public readonly data: readonly APIApplicationCommandInteractionDataOption[];

	/**
	 * Entities Discord resolved for the interaction.
	 */
	public readonly resolved: InteractionResolvedData;

	/**
	 * The bottom-level options after hoisting the selected subcommand branch.
	 *
	 * @internal
	 */
	private readonly _options: readonly APIApplicationCommandInteractionDataOption[];

	/**
	 * The selected subcommand, or `null` if none was selected.
	 *
	 * @internal
	 */
	private readonly _subcommand: string | null;

	/**
	 * The selected subcommand group, or `null` if none was selected.
	 *
	 * @internal
	 */
	private readonly _group: string | null;

	/**
	 * Creates an option resolver.
	 *
	 * @param data The options supplied with the interaction.
	 * @param resolved Entities resolved from option IDs.
	 */
	public constructor(
		data: readonly APIApplicationCommandInteractionDataOption[] = [],
		resolved: InteractionResolvedData
	) {
		this.data = data;
		this.resolved = resolved;
		let options = data;
		if (options[0]?.type === ApplicationCommandOptionType.SubcommandGroup) {
			this._group = options[0].name;
			options = options[0].options ?? [];
		} else {
			this._group = null;
		}

		if (options[0]?.type === ApplicationCommandOptionType.Subcommand) {
			this._subcommand = options[0].name;
			options = options[0].options ?? [];
		} else {
			this._subcommand = null;
		}

		this._options = options;
	}

	/**
	 * Gets a bottom-level option by name.
	 *
	 * @param name The option name.
	 * @param required Whether to throw when the option is missing.
	 * @returns The matching option, or `null` when it is optional and missing.
	 */
	public get<Required extends boolean = false>(
		name: string,
		required?: Required
	): RequiredIf<Required, APIApplicationCommandInteractionDataOption>;
	public get(name: string, required = false): APIApplicationCommandInteractionDataOption | null {
		const option = this._options.find(entry => entry.name === name) ?? null;
		if (!option && required) {
			throw new Error(`Missing required option "${name}".`);
		}

		return option;
	}

	/**
	 * Gets the selected subcommand.
	 *
	 * @param required Whether to throw when no subcommand was selected.
	 * @returns The subcommand name, or `null` when it is optional and absent.
	 */
	public getSubcommand<Required extends boolean = true>(
		required?: Required
	): RequiredIf<Required, string>;
	public getSubcommand(required = true): string | null {
		if (!this._subcommand && required) {
			throw new Error("A subcommand was not selected.");
		}

		return this._subcommand;
	}

	/**
	 * Gets the selected subcommand group.
	 *
	 * @param required Whether to throw when no group was selected.
	 * @returns The group name, or `null` when it is optional and absent.
	 */
	public getSubcommandGroup<Required extends boolean = false>(
		required?: Required
	): RequiredIf<Required, string>;
	public getSubcommandGroup(required = false): string | null {
		if (!this._group && required) {
			throw new Error("A subcommand group was not selected.");
		}

		return this._group;
	}

	/**
	 * Gets a string option.
	 *
	 * @param name The option name.
	 * @param required Whether the option is required.
	 * @returns The string value.
	 */
	public getString<R extends boolean = false>(name: string, required?: R): RequiredIf<R, string>;
	public getString(name: string, required = false): string | null {
		return this.value(name, ApplicationCommandOptionType.String, required);
	}

	/**
	 * Gets an integer option.
	 *
	 * @param name The option name.
	 * @param required Whether the option is required.
	 * @returns The integer value.
	 */
	public getInteger<R extends boolean = false>(
		name: string,
		required?: R
	): RequiredIf<R, number>;
	public getInteger(name: string, required = false): number | null {
		return this.value(name, ApplicationCommandOptionType.Integer, required);
	}

	/**
	 * Gets a number option.
	 *
	 * @param name The option name.
	 * @param required Whether the option is required.
	 * @returns The numeric value.
	 */
	public getNumber<R extends boolean = false>(name: string, required?: R): RequiredIf<R, number>;
	public getNumber(name: string, required = false): number | null {
		return this.value(name, ApplicationCommandOptionType.Number, required);
	}

	/**
	 * Gets a boolean option.
	 *
	 * @param name The option name.
	 * @param required Whether the option is required.
	 * @returns The boolean value.
	 */
	public getBoolean<R extends boolean = false>(
		name: string,
		required?: R
	): RequiredIf<R, boolean>;
	public getBoolean(name: string, required = false): boolean | null {
		return this.value(name, ApplicationCommandOptionType.Boolean, required);
	}

	/**
	 * Gets a resolved user option.
	 *
	 * @param name The option name.
	 * @param required Whether the option is required.
	 * @returns The resolved user.
	 */
	public getUser<R extends boolean = false>(name: string, required?: R): RequiredIf<R, User>;
	public getUser(name: string, required = false): User | null {
		return this.entity(
			name,
			ApplicationCommandOptionType.User,
			this.resolved.users,
			required
		);
	}

	/**
	 * Gets the resolved member for a user option.
	 *
	 * @param name The option name.
	 * @param required Whether the option is required.
	 * @returns The resolved guild member.
	 */
	public getMember<R extends boolean = false>(name: string, required?: R): RequiredIf<R, Member>;
	public getMember(name: string, required = false): Member | null {
		return this.entity(
			name,
			ApplicationCommandOptionType.User,
			this.resolved.members,
			required
		);
	}

	/**
	 * Gets a resolved role option.
	 *
	 * @param name The option name.
	 * @param required Whether the option is required.
	 * @returns The resolved role.
	 */
	public getRole<R extends boolean = false>(name: string, required?: R): RequiredIf<R, Role>;
	public getRole(name: string, required = false): Role | null {
		return this.entity(
			name,
			ApplicationCommandOptionType.Role,
			this.resolved.roles,
			required
		);
	}

	/**
	 * Gets a resolved channel option.
	 *
	 * @param name The option name.
	 * @param required Whether the option is required.
	 * @returns The resolved channel.
	 */
	public getChannel<R extends boolean = false>(
		name: string,
		required?: R
	): RequiredIf<R, ResolvedChannel>;
	public getChannel(name: string, required = false): ResolvedChannel | null {
		return this.entity(
			name,
			ApplicationCommandOptionType.Channel,
			this.resolved.channels,
			required
		);
	}

	/**
	 * Gets a resolved attachment option.
	 *
	 * @param name The option name.
	 * @param required Whether the option is required.
	 * @returns The resolved attachment.
	 */
	public getAttachment<R extends boolean = false>(
		name: string,
		required?: R
	): RequiredIf<R, Attachment>;
	public getAttachment(name: string, required = false): Attachment | null {
		return this.entity(
			name,
			ApplicationCommandOptionType.Attachment,
			this.resolved.attachments,
			required
		);
	}

	/**
	 * Gets a mentionable option.
	 *
	 * @param name The option name.
	 * @param required Whether to throw when Discord did not resolve the option.
	 * @returns The resolved member, user, or role.
	 */
	public getMentionable(name: string, required = false): User | Member | Role | null {
		const id = this.value<Snowflake>(
			name,
			ApplicationCommandOptionType.Mentionable,
			required
		);
		const result = id
			? (this.resolved.members.get(id) ??
				this.resolved.users.get(id) ??
				this.resolved.roles.get(id))
			: null;
		if (!result && required) {
			throw new Error(`Discord did not resolve option "${name}".`);
		}

		return result ?? null;
	}

	/**
	 * Gets and validates the scalar value of an option.
	 *
	 * @param name The option name.
	 * @param type The required option type.
	 * @param required Whether to throw when the option is absent.
	 * @returns The option value.
	 *
	 * @internal
	 */
	private value<Value>(
		name: string,
		type: ApplicationCommandOptionType,
		required: boolean
	): Value | null {
		const option = this.get(name, required);
		if (!option) return null;

		if (option.type !== type || !("value" in option)) {
			throw new TypeError(`Option "${name}" is not of the expected type.`);
		}

		return option.value as Value;
	}

	/**
	 * Resolves an entity referenced by an option value.
	 *
	 * @param name The option name.
	 * @param type The required option type.
	 * @param values Resolved entities keyed by ID.
	 * @param required Whether to throw when the entity is absent.
	 * @returns The resolved entity.
	 *
	 * @internal
	 */
	private entity<Value>(
		name: string,
		type: ApplicationCommandOptionType,
		values: ReadonlyMap<Snowflake, Value>,
		required: boolean
	): Value | null {
		const id = this.value<Snowflake>(name, type, required);
		const result = id ? values.get(id) : undefined;
		if (!result && required) {
			throw new Error(`Discord did not resolve option "${name}".`);
		}

		return result ?? null;
	}
}
