import {
	ApplicationCommandOptionType,
	type APIApplicationCommandInteractionDataOption,
	type APIApplicationCommandInteractionDataIntegerOption,
	type APIApplicationCommandInteractionDataNumberOption,
	type APIApplicationCommandInteractionDataStringOption
} from "@discordjs/core";
import type { RequiredIf } from "./CommandInteractionOptionResolver.js";

/**
 * Resolves subcommands and focused values for autocomplete interactions.
 */
export class AutocompleteInteractionOptionResolver {
	/**
	 * The original top-level options.
	 */
	public readonly data: readonly APIApplicationCommandInteractionDataOption[];

	/**
	 * Options nested below the selected subcommand path.
	 *
	 * @internal
	 */
	private readonly options: readonly APIApplicationCommandInteractionDataOption[];

	/**
	 * The selected subcommand name.
	 *
	 * @internal
	 */
	private readonly subcommand: string | null;

	/**
	 * The selected subcommand-group name.
	 *
	 * @internal
	 */
	private readonly group: string | null;

	/**
	 * Creates an autocomplete option resolver.
	 *
	 * @param data The options supplied with the interaction.
	 */
	public constructor(data: readonly APIApplicationCommandInteractionDataOption[] = []) {
		this.data = data;
		let options = data;
		if (options[0]?.type === ApplicationCommandOptionType.SubcommandGroup) {
			this.group = options[0].name;
			options = options[0].options ?? [];
		} else {
			this.group = null;
		}

		if (options[0]?.type === ApplicationCommandOptionType.Subcommand) {
			this.subcommand = options[0].name;
			options = options[0].options ?? [];
		} else {
			this.subcommand = null;
		}

		this.options = options;
	}

	/**
	 * Gets the selected subcommand.
	 *
	 * @param required Whether to throw when no subcommand was selected.
	 * @returns The selected subcommand name.
	 */
	public getSubcommand<R extends boolean = true>(required?: R): RequiredIf<R, string>;
	public getSubcommand(required = true): string | null {
		if (!this.subcommand && required) {
			throw new Error("A subcommand was not selected.");
		}

		return this.subcommand;
	}

	/**
	 * Gets the selected subcommand group.
	 *
	 * @param required Whether to throw when no group was selected.
	 * @returns The selected subcommand group name.
	 */
	public getSubcommandGroup<R extends boolean = false>(required?: R): RequiredIf<R, string>;
	public getSubcommandGroup(required = false): string | null {
		if (!this.group && required) {
			throw new Error("A subcommand group was not selected.");
		}

		return this.group;
	}

	/**
	 * Gets the option that Discord marked as focused.
	 *
	 * @returns The focused option without its `focused` marker.
	 */
	public getFocusedOption(): Omit<FocusedOption, "focused"> {
		const focused = this.options.find(option => "focused" in option && option.focused) as
			FocusedOption | undefined;
		if (!focused) {
			throw new Error("No focused option exists for this autocomplete interaction.");
		}

		const { focused: _, ...option } = focused;
		return option;
	}

	/**
	 * Gets the value of the focused option.
	 *
	 * @returns The focused option's string or numeric value.
	 */
	public getFocused(): string | number {
		return this.getFocusedOption().value;
	}
}
type FocusedOption =
	| APIApplicationCommandInteractionDataStringOption
	| APIApplicationCommandInteractionDataIntegerOption
	| APIApplicationCommandInteractionDataNumberOption;
