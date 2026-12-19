import { ComponentType, type Snowflake } from "@discordjs/core";
import type { Member, Role } from "../guilds/index.js";
import type { Attachment, ResolvedChannel } from "../messages/index.js";
import type { User } from "../users/index.js";
import type { InteractionResolvedData } from "./Interactions.js";

/**
 * A submitted modal component with a custom ID.
 */
export type ModalSubmitComponent = {
	/**
	 * The submitted component type.
	 */
	type: ComponentType;

	/**
	 * The component's developer-defined custom ID.
	 */
	customId: string | null;

	/**
	 * The submitted text, radio selection, checkbox value, or RGB color.
	 */
	value: string | boolean | number | null;

	/**
	 * IDs or strings submitted by a select or file-upload component.
	 */
	values: Snowflake[];

	/**
	 * Child components nested inside this component.
	 */
	components: ModalSubmitComponent[];
};

/**
 * A submitted modal component with a custom ID.
 */
export type ModalSubmitField = ModalSubmitComponent & {
	/**
	 * The component's developer-defined custom ID.
	 */
	customId: string;
};

/**
 * Provides convenient access to components submitted by a modal.
 */
export class ModalInteractionOptionResolver {
	/**
	 * Submitted fields keyed by custom ID.
	 *
	 * @internal
	 */
	private readonly fields = new Map<string, ModalSubmitField>();

	/**
	 * Entities resolved from submitted component values.
	 *
	 * @internal
	 */
	private readonly resolved: InteractionResolvedData;

	/**
	 * Creates a modal option resolver.
	 *
	 * @param components Components submitted with the modal.
	 * @param resolved Entities resolved from submitted component values.
	 */
	public constructor(
		components: ModalSubmitComponent[] = [],
		resolved: InteractionResolvedData
	) {
		this.resolved = resolved;
		for (const component of components) this.collect(component);
	}

	/**
	 * Gets a submitted modal component.
	 *
	 * @param customId The component custom ID.
	 * @returns The submitted component.
	 */
	public get(customId: string): ModalSubmitField {
		const field = this.fields.get(customId);
		if (!field) {
			throw new Error(`No modal component has custom ID "${customId}".`);
		}

		return field;
	}

	/**
	 * Gets a submitted modal component.
	 *
	 * @param customId The component custom ID.
	 * @returns The submitted component.
	 */
	public getField(customId: string): ModalSubmitField {
		return this.get(customId);
	}

	/**
	 * Gets the submitted value of a text input.
	 *
	 * @param customId The text-input custom ID.
	 * @returns The submitted text.
	 */
	public getTextInputValue(customId: string): string {
		const value = this.getTyped(customId, ComponentType.TextInput).value;
		if (typeof value !== "string") {
			throw new TypeError(`Modal component "${customId}" has no text value.`);
		}

		return value;
	}

	/**
	 * Gets the submitted value of a text input.
	 *
	 * @param customId The text-input custom ID.
	 * @returns The submitted text.
	 */
	public getTextInput(customId: string): string {
		return this.getTextInputValue(customId);
	}

	/** Returns a checkbox's submitted boolean, including an unchecked false value. */
	public getCheckboxValue(customId: string): boolean {
		const value = this.getTyped(customId, ComponentType.Checkbox).value;
		if (typeof value !== "boolean")
			throw new TypeError(`Modal checkbox "${customId}" has no boolean value.`);
		return value;
	}

	/** Returns a radio group's selected value, or null when no option was selected. */
	public getRadioGroupValue(customId: string): string | null {
		const value = this.getTyped(customId, ComponentType.RadioGroup).value;
		if (value !== null && typeof value !== "string")
			throw new TypeError(`Modal radio group "${customId}" has an invalid value.`);
		return value;
	}

	/** Returns a color picker's RGB color as an integer, or null when no color was selected. */
	public getColorPickerValue(customId: string): number | null {
		const value = this.getTyped(customId, ComponentType.ColorPicker).value;
		if (value !== null && typeof value !== "number")
			throw new TypeError(`Modal color picker "${customId}" has an invalid value.`);
		return value;
	}

	/** Returns the selected checkbox-group values. */
	public getCheckboxGroupValues(customId: string): string[] {
		return [...this.values(customId, ComponentType.CheckboxGroup)];
	}

	/**
	 * Gets the values submitted by a string select menu.
	 *
	 * @param customId The string-select custom ID.
	 * @returns The selected strings.
	 */
	public getStringSelectValues(customId: string): string[] {
		return [...this.values(customId, ComponentType.StringSelect)];
	}

	/**
	 * Gets the users submitted by a user select menu.
	 *
	 * @param customId The user-select custom ID.
	 * @returns The selected users.
	 */
	public getSelectedUsers(customId: string): User[] {
		return this.resolve(this.values(customId, ComponentType.UserSelect), this.resolved.users);
	}

	/**
	 * Gets the members submitted by a user select menu.
	 *
	 * @param customId The user-select custom ID.
	 * @returns The selected members.
	 */
	public getSelectedMembers(customId: string): Member[] {
		return this.resolve(
			this.values(customId, ComponentType.UserSelect),
			this.resolved.members
		);
	}

	/**
	 * Gets the roles submitted by a role select menu.
	 *
	 * @param customId The role-select custom ID.
	 * @returns The selected roles.
	 */
	public getSelectedRoles(customId: string): Role[] {
		return this.resolve(this.values(customId, ComponentType.RoleSelect), this.resolved.roles);
	}

	/**
	 * Gets the channels submitted by a channel select menu.
	 *
	 * @param customId The channel-select custom ID.
	 * @returns The selected channels.
	 */
	public getSelectedChannels(customId: string): ResolvedChannel[] {
		return this.resolve(
			this.values(customId, ComponentType.ChannelSelect),
			this.resolved.channels
		);
	}

	/**
	 * Gets the users and roles submitted by a mentionable select menu.
	 *
	 * @param customId The mentionable-select custom ID.
	 * @returns The selected users and roles.
	 */
	public getSelectedMentionables(customId: string): (User | Role)[] {
		return this.values(customId, ComponentType.MentionableSelect)
			.map(id => this.resolved.users.get(id) ?? this.resolved.roles.get(id)!)
			.filter(Boolean);
	}

	/**
	 * Gets attachments submitted by a file upload.
	 *
	 * @param customId The file-upload custom ID.
	 * @returns The submitted attachments.
	 */
	public getAttachments(customId: string): Attachment[] {
		return this.resolve(
			this.values(customId, ComponentType.FileUpload),
			this.resolved.attachments
		);
	}

	/**
	 * Gets a modal component and validates its type.
	 *
	 * @param customId The component custom ID.
	 * @param type The required component type.
	 * @returns The validated component.
	 *
	 * @internal
	 */
	private getTyped(customId: string, type: ComponentType): ModalSubmitField {
		const field = this.get(customId);
		if (field.type !== type) {
			throw new TypeError(`Modal component "${customId}" is not type ${type}.`);
		}

		return field;
	}

	/**
	 * Gets submitted IDs from a select or file component.
	 *
	 * @param customId The component custom ID.
	 * @param type The required component type.
	 * @returns The submitted IDs.
	 *
	 * @internal
	 */
	private values(customId: string, type: ComponentType): Snowflake[] {
		return this.getTyped(customId, type).values;
	}

	/**
	 * Resolves submitted IDs against a collection.
	 *
	 * @param ids The submitted IDs.
	 * @param values Resolved values keyed by ID.
	 * @returns Values found for the submitted IDs.
	 *
	 * @internal
	 */
	private resolve<Value>(ids: Snowflake[], values: ReadonlyMap<Snowflake, Value>): Value[] {
		return ids
			.map(id => values.get(id))
			.filter((value): value is Value => value !== undefined);
	}

	/**
	 * Recursively indexes modal components by custom ID.
	 *
	 * @param value A component or component container.
	 *
	 * @internal
	 */
	private collect(component: ModalSubmitComponent): void {
		if (component.customId !== null) {
			this.fields.set(component.customId, component as ModalSubmitField);
		}

		for (const child of component.components) this.collect(child);
	}
}
