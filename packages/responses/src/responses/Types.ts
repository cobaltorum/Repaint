import type { RESTPostAPIChannelMessageJSONBody, Snowflake } from "@discordjs/core";

/** The Discord message fields controlled by a reusable response. */
export type ResponseBody = Pick<
	RESTPostAPIChannelMessageJSONBody,
	"allowed_mentions" | "components" | "content" | "embeds" | "flags"
>;

/** The semantic outcome represented by a reusable response. */
export type ResponseType = "normal" | "error";

/** A primitive value accepted by the response template language. */
export type ResponseTemplatePrimitive = boolean | number | string | null;

/** A JSON-like object accepted by the response template language. */
export interface ResponseTemplateObject {
	/** A template value keyed by its Discord API field name. */
	readonly [key: string]: ResponseTemplateValue | undefined;
}

/**
 * A strict comparison supported by both condition syntaxes.
 */
export type ResponseConditionOperator =
	"eq" | "ne" | "lt" | "lte" | "gt" | "gte" | "contains" | "starts_with" | "ends_with";

/**
 * A literal operand or an explicit reference to a declared variable.
 */
export type ResponseConditionOperand = ResponseTemplatePrimitive | { readonly $var: string };

/**
 * An expression string or a structured comparison/logical condition.
 */
export type ResponseCondition =
	| string
	| {
			readonly left: ResponseConditionOperand;
			readonly operator: ResponseConditionOperator;
			readonly right: ResponseConditionOperand;
	  }
	| { readonly all: readonly ResponseCondition[] }
	| { readonly any: readonly ResponseCondition[] }
	| { readonly not: ResponseCondition };

/** A structural conditional in a response template. */
export interface ResponseTemplateConditional {
	/**
	 * The expression or structured condition selecting the rendered branch.
	 */
	readonly $if: ResponseCondition;

	/**
	 * The value rendered when the condition passes.
	 */
	readonly $then: ResponseTemplateValue;

	/**
	 * The value rendered when the condition fails, or omission when absent.
	 */
	readonly $else?: ResponseTemplateValue;
}

/** A reusable loop over a collection response variable. */
export interface ResponseTemplateLoop {
	/** The collection variable to iterate. */
	readonly $each: string;

	/** The local name used to access each collection item. */
	readonly $as: string;

	/** The value rendered once for every collection item. */
	readonly $template: ResponseTemplateValue;

	/** Text inserted between rendered string items. */
	readonly $separator?: string;
}

/** A value accepted by the response template compiler. */
export type ResponseTemplateValue =
	| ResponseTemplatePrimitive
	| ResponseTemplateObject
	| ResponseTemplateConditional
	| ResponseTemplateLoop
	| readonly ResponseTemplateValue[];

/** A Discord response body before template compilation and rendering. */
export type ResponseTemplate = ResponseTemplateObject;

/** A primitive type supported by a response variable definition. */
export type ResponseVariableType = "boolean" | "number" | "string";

/** Metadata describing one response variable. */
export interface ResponsePrimitiveVariableDefinition<
	Type extends ResponseVariableType = ResponseVariableType,
	Nullable extends boolean = boolean
> {
	/** The primitive value type accepted by the renderer. */
	readonly type: Type;

	/** A dashboard-facing explanation of the value. */
	readonly description: string;

	/** An example value used by dashboard previews. */
	readonly example: ResponseVariableTypeMap[Type];

	/** Whether the render call may explicitly supply null. */
	readonly nullable?: Nullable;
}

/** Metadata describing a collection response variable. */
export interface ResponseCollectionVariableDefinition<
	Items extends ResponseVariableDefinitions = ResponseVariableDefinitions
> {
	/** The collection variable discriminator. */
	readonly type: "collection";

	/** A dashboard-facing explanation of the collection. */
	readonly description: string;

	/** Metadata describing every property available on a collection item. */
	readonly items: Items;

	/** Example collection items used by dashboard previews. */
	readonly example: readonly ResponseVariableValues<Items>[];
}

/** Metadata describing one response variable. */
export type ResponseVariableDefinition =
	ResponseCollectionVariableDefinition | ResponsePrimitiveVariableDefinition;

/** Response variables keyed by their template names. */
export type ResponseVariableDefinitions = Readonly<Record<string, ResponseVariableDefinition>>;

/** A reusable response definition. */
export interface ResponseDefinition<Variables extends ResponseVariableDefinitions> {
	/**
	 * The readable name displayed in response catalogs and editors.
	 */
	readonly label: string;

	/** The semantic outcome represented by the response. */
	readonly type: ResponseType;

	/**
	 * Whether the response is a Discord message or the text of a file Repaint sends.
	 *
	 * @default "message"
	 */
	readonly format?: ResponseFormat;

	/** Metadata for every variable available to the response template. */
	readonly variables: Variables;

	/** The template used when a guild has no override. */
	readonly default: ResponseTemplate;

	/**
	 * Files Repaint generates and sends with the response, keyed by a stable ID. Guilds may turn
	 * each one off, but can't attach their own files.
	 */
	readonly attachments?: Readonly<Record<string, ResponseAttachmentDefinition>>;
}

/**
 * How a response is delivered. A text response's template is `{ content: [block, ...] }`, and it
 * renders to the plain text of a file instead of a message.
 */
export type ResponseFormat = "message" | "text";

/** A file Repaint generates and sends with a response. */
export interface ResponseAttachmentDefinition {
	/** The readable name displayed in editors. */
	readonly label: string;

	/** A dashboard-facing explanation of the file's contents. */
	readonly description: string;

	/** An example of the file's name, used by dashboard previews. */
	readonly filename: string;
}

/** Maps response-variable metadata kinds to their runtime values. */
export interface ResponseVariableTypeMap {
	/** A boolean response variable. */
	readonly boolean: boolean;

	/** A numeric response variable. */
	readonly number: number;

	/** A textual response variable. */
	readonly string: string;
}

/** Infers the runtime value accepted by one response-variable definition. */
export type InferResponseVariable<Definition extends ResponseVariableDefinition> =
	Definition extends ResponseCollectionVariableDefinition<infer Items>
		? readonly ResponseVariableValues<Items>[]
		: Definition extends ResponsePrimitiveVariableDefinition
			? | ResponseVariableTypeMap[Definition["type"]]
				| (Definition["nullable"] extends true ? null : never)
			: never;

/** Runtime values inferred from a response-variable definition map. */
export type ResponseVariableValues<Definitions extends ResponseVariableDefinitions> = {
	readonly [Name in keyof Definitions]: InferResponseVariable<Definitions[Name]>;
};

/** A problem caused by a guild-authored response template or its rendered body. */
export interface ResponseDiagnostic {
	/** The guild whose response produced the diagnostic. */
	readonly guildId: Snowflake;

	/** The response definition that produced the diagnostic. */
	readonly responseKey: string;

	/** The processing stage that detected the problem. */
	readonly stage: "compile" | "render" | "discord";

	/** A stable machine-readable diagnostic identifier. */
	readonly code: string;

	/** A dashboard-facing explanation of the problem. */
	readonly message: string;

	/** The template or message path associated with the problem. */
	readonly path?: readonly (number | string)[];

	/** The Unix timestamp in milliseconds when the problem occurred. */
	readonly occurredAt: number;
}

/** The result of rendering one configured response. */
export type ResponseRenderResult =
	ResponseReadyResult | ResponseSkippedResult | ResponseInvalidResult;

/** The result of rendering a text response. */
export type ResponseTextResult =
	ResponseTextReadyResult | ResponseSkippedResult | ResponseInvalidResult;

/** A text response's rendered text. */
export interface ResponseTextReadyResult {
	/** The successful render status. */
	readonly status: "ready";

	/** The semantic outcome represented by the response. */
	readonly type: ResponseType;

	/** The rendered text. */
	readonly text: string;
}

/** A response body that is ready for Discord delivery. */
export interface ResponseReadyResult {
	/** The successful render status. */
	readonly status: "ready";

	/** The semantic outcome represented by the response. */
	readonly type: ResponseType;

	/** The rendered Discord message body. */
	readonly body: ResponseBody;

	/**
	 * Set when a value was too long for Discord and the message was shortened to send, so the
	 * template's author can be told to add `truncate` there.
	 */
	readonly shortened?: true;
}

/** A response intentionally omitted from delivery. */
export interface ResponseSkippedResult {
	/** The skipped render status. */
	readonly status: "skipped";

	/** The semantic outcome represented by the response. */
	readonly type: ResponseType;

	/** Why the renderer omitted the response. */
	readonly reason: "disabled" | "empty";
}

/** A response that cannot be delivered safely. */
export interface ResponseInvalidResult {
	/** The invalid render status. */
	readonly status: "invalid";

	/** The semantic outcome represented by the response. */
	readonly type: ResponseType;

	/** The customization problem discovered during rendering. */
	readonly diagnostic: ResponseDiagnostic;
}
