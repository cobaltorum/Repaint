/** One thing wrong with some settings. */
export interface Issue {
	readonly path: readonly (string | number)[];
	readonly message: string;
}

/** Checked settings with what was missing filled in, or what's wrong with them. */
export type Checked<Value> = { readonly value: Value } | { readonly issues: readonly Issue[] };

/** Whatever JSON can hold. */
export type Json = boolean | number | string | null | readonly Json[] | JsonObject;

export interface JsonObject {
	readonly [key: string]: Json | undefined;
}

/** A Discord message whose text can hold variables, conditions and loops. */
export type MessageTemplate = JsonObject;

/** Whether a template is a Discord message or the text of a file Repaint sends. */
export type MessageFormat = "message" | "text";

/** A file Repaint makes and sends along with a message. */
export interface MessageAttachment {
	readonly label: string;
	readonly description: string;
	/** An example of its name, for previews. */
	readonly filename: string;
}

/** A finished message, as Discord takes it. */
export interface MessageBody {
	readonly content?: string | null;
	readonly embeds?: readonly JsonObject[];
	readonly components?: readonly JsonObject[];
	readonly flags?: number;
}

/** A variable that a template can use. */
export type VariableDefinition =
	| {
			readonly type: "boolean" | "number" | "string";
			readonly description: string;
			/** The value previews show. */
			readonly example: boolean | number | string;
			readonly nullable?: boolean;
	  }
	| {
			readonly type: "collection";
			readonly description: string;
			readonly example: readonly JsonObject[];
			/** The variables each item has. */
			readonly items: VariableDefinitions;
	  };

export interface VariableDefinitions {
	readonly [name: string]: VariableDefinition;
}
