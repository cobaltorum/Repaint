import {
	compileResponse,
	createResponseVariableExample,
	CommonResponseVariableDefinitions,
	ExecutorMemberVariableDefinitions,
	InfractionListEntryVariableDefinitions,
	InfractionVariableDefinitions,
	MemberVariableDefinitions,
	ResponseTemplateCompilationError,
	UserVariableDefinitions,
	type CompiledResponse,
	type ResponseTemplate,
	type ResponseVariableDefinition,
	type ResponseVariableDefinitions
} from "@repaint/responses";

import {
	compileExpression,
	describeExpressionType,
	ExpressionError,
	type CompiledExpression,
	type ExpressionScope,
	type ExpressionType
} from "./Expressions.js";
import {
	CustomCommandMessageVariables,
	isCustomCommandMessageResponse,
	type CustomCommandMessage,
	type CustomCommandMessageKind
} from "./Messages.js";
import {
	MaximumCustomCommandDepth,
	MaximumCustomCommandSteps,
	nestedStepLists,
	type CustomCommand,
	type CustomCommandArgument,
	type CustomCommandStep,
	type PunishStep,
	type RoleStep
} from "./Schema.js";

/**
 * Variable definitions keyed by name.
 */
type Definitions = Record<string, ResponseVariableDefinition>;

/**
 * A path into a custom command, such as `["steps", 0, "then", 1, "template"]`.
 */
export type CustomCommandPath = readonly (string | number)[];

/**
 * A problem that keeps a custom command from being saved.
 */
export interface CustomCommandDiagnostic {
	/** Where the problem is, relative to the command. */
	readonly path: CustomCommandPath;

	/** What is wrong, in plain words. */
	readonly message: string;
}

/**
 * A step ready to run, with its expressions and messages compiled.
 */
export type CompiledCustomCommandStep =
	| {
			readonly type: "Reply";
			readonly source: CustomCommandStep & { type: "Reply" };
			readonly response: CompiledResponse;
	  }
	| {
			readonly type: "SendMessage";
			readonly source: CustomCommandStep & { type: "SendMessage" };
			readonly channel: CompiledExpression;
			readonly response: CompiledResponse;
	  }
	| {
			readonly type: "Fail";
			readonly source: CustomCommandStep & { type: "Fail" };
			readonly response: CompiledResponse;
	  }
	| { readonly type: "Stop"; readonly source: CustomCommandStep & { type: "Stop" } }
	| {
			readonly type: "SetVariable";
			readonly source: CustomCommandStep & { type: "SetVariable" };
			readonly value: CompiledExpression;
	  }
	| {
			readonly type: "If";
			readonly source: CustomCommandStep & { type: "If" };
			readonly condition: CompiledExpression;
			readonly then: readonly CompiledCustomCommandStep[];
			readonly else: readonly CompiledCustomCommandStep[];
	  }
	| {
			readonly type: "Switch";
			readonly source: CustomCommandStep & { type: "Switch" };
			readonly value: CompiledExpression;
			readonly cases: readonly {
				readonly values: readonly (string | number | boolean)[];
				readonly steps: readonly CompiledCustomCommandStep[];
			}[];
			readonly default: readonly CompiledCustomCommandStep[];
	  }
	| {
			readonly type: "GetMember" | "GetInfractions";
			readonly source: CustomCommandStep & { type: "GetMember" | "GetInfractions" };
			readonly user: CompiledExpression;
	  }
	| {
			readonly type: "Punish";
			readonly source: PunishStep;
			readonly user: CompiledExpression;
			readonly reason: CompiledResponse;
			readonly duration: CompiledResponse;
	  }
	| {
			readonly type: "AddRoles" | "RemoveRoles";
			readonly source: RoleStep;
			readonly user: CompiledExpression;
	  }
	| {
			readonly type: GenericStepType;
			readonly source: CustomCommandStep;
			readonly expressions: Readonly<Record<string, CompiledExpression>>;
			readonly texts: Readonly<Record<string, CompiledResponse>>;
			readonly response: CompiledResponse | null;
			readonly branches: readonly (readonly CompiledCustomCommandStep[])[];
	  };

/**
 * Step types compiled into the shared shape: their expressions and texts by field name, an
 * optional message, and any nested step lists.
 */
export type GenericStepType =
	| "DirectMessage"
	| "ManageMessage"
	| "UpdateInfraction"
	| "DeleteInfraction"
	| "SetNickname"
	| "Timeout"
	| "Wait"
	| "Prompt"
	| "EditMessage"
	| "Lookup"
	| "Remember"
	| "Recall"
	| "Forget"
	| "Schedule"
	| "ForEach"
	| "Repeat"
	| "Leaderboard";

/**
 * The result of analyzing a custom command.
 */
export interface CustomCommandAnalysis {
	/** The runnable plan, or null when the command has problems. */
	readonly steps: readonly CompiledCustomCommandStep[] | null;

	/** Every problem found. */
	readonly diagnostics: readonly CustomCommandDiagnostic[];

	/**
	 * The variables available to each step, keyed by its path joined with dots, such as
	 * `steps.0.then.1`. Editors use it to suggest variables.
	 */
	readonly scopes: ReadonlyMap<string, ResponseVariableDefinitions>;
}

/**
 * Infraction details without their `infraction_` prefix, for step outputs.
 */
const InfractionDetailDefinitions: ResponseVariableDefinitions = Object.fromEntries(
	Object.entries(InfractionVariableDefinitions).map(([name, definition]) => [
		name.replace(/^infraction_/, ""),
		definition
	])
);

/**
 * Variables available to every custom command, before its arguments.
 */
export const CustomCommandBaseVariableDefinitions = {
	...CommonResponseVariableDefinitions,
	...ExecutorMemberVariableDefinitions,
	command_name: {
		type: "string",
		description: "The name of the command.",
		example: "review"
	},
	channel_id: {
		type: "string",
		description: "The ID of the channel the command ran in.",
		example: "234567890123456789"
	},
	channel_name: {
		type: "string",
		description: "The name of the channel the command ran in.",
		example: "general"
	},
	channel_mention: {
		type: "string",
		description: "A mention of the channel the command ran in.",
		example: "<#234567890123456789>"
	}
} as const satisfies ResponseVariableDefinitions;

/**
 * Builds the variables one argument provides.
 *
 * @param argument The argument.
 * @returns Its variables, such as `args.user` and `args.user.mention`.
 */
export function createArgumentVariables(argument: CustomCommandArgument): Definitions {
	const name = `args.${argument.name}`;
	const nullable =
		!argument.required && argument.default === null && argument.type !== "boolean";
	const primitive = (
		type: "string" | "number" | "boolean",
		description: string,
		example: string | number | boolean,
		isNullable = nullable
	): ResponseVariableDefinition =>
		({ type, description, example, nullable: isNullable }) as never;

	switch (argument.type) {
		case "string":
		case "text":
			return { [name]: primitive("string", argument.description, "example") };

		case "integer":
		case "number":
			return { [name]: primitive("number", argument.description, 3) };

		case "boolean":
			return { [name]: primitive("boolean", argument.description, true) };

		case "choice":
			return {
				[name]: primitive(
					"string",
					argument.description,
					argument.choices[0]?.value ?? ""
				),
				[`${name}.name`]: primitive(
					"string",
					"The name of the chosen option.",
					argument.choices[0]?.name ?? ""
				)
			};

		case "duration":
			return {
				[name]: primitive("string", argument.description, "1h"),
				[`${name}.ms`]: primitive(
					"number",
					"The duration in milliseconds, or empty when permanent.",
					3_600_000,
					true
				)
			};

		case "user":
		case "member":
			return {
				[name]: primitive("string", argument.description, "123456789012345678"),
				...prefixDefinitions(
					`${name}.`,
					argument.type === "user"
						? UserVariableDefinitions
						: MemberVariableDefinitions,
					nullable
				)
			};

		case "channel":
		case "role":
			return {
				[name]: primitive("string", argument.description, "234567890123456789"),
				[`${name}.name`]: primitive(
					"string",
					`The ${argument.type}'s name.`,
					"general"
				),
				[`${name}.mention`]: primitive(
					"string",
					`A mention of the ${argument.type}.`,
					argument.type === "role"
						? "<@&234567890123456789>"
						: "<#234567890123456789>"
				)
			};
	}
}

/**
 * Builds the outputs a step provides under `steps.<id>.`.
 *
 * @param step The step, with an ID.
 * @returns Its output variables.
 */
export function createStepOutputVariables(step: CustomCommandStep & { id: string }): Definitions {
	const prefix = `steps.${step.id}.`;
	const result = (description: string): Definitions => ({
		[`${prefix}ok`]: {
			type: "boolean",
			description: `Whether ${description} succeeded.`,
			example: true
		},
		[`${prefix}error`]: {
			type: "string",
			description: "Why it failed, or empty when it succeeded.",
			example: "That member is above you.",
			nullable: true
		}
	});

	switch (step.type) {
		case "Reply":
		case "SendMessage":
			return {
				[`${prefix}message.id`]: {
					type: "string",
					description: "The ID of the sent message.",
					example: "345678901234567890"
				}
			};

		case "GetMember":
			return {
				[`${prefix}found`]: {
					type: "boolean",
					description: "Whether the member is in the server.",
					example: true
				},
				...prefixDefinitions(`${prefix}member.`, MemberVariableDefinitions, true)
			};

		case "GetInfractions":
			return {
				[`${prefix}count`]: {
					type: "number",
					description: "How many infractions were found.",
					example: 2
				},
				[`${prefix}infractions`]: {
					type: "collection",
					description: "The infractions, newest first.",
					items: InfractionListEntryVariableDefinitions,
					example: [
						createResponseVariableExample(InfractionListEntryVariableDefinitions)
					]
				}
			};

		case "Punish":
			return {
				...result("the punishment"),
				...prefixDefinitions(`${prefix}infraction.`, InfractionDetailDefinitions, true)
			};

		case "AddRoles":
		case "RemoveRoles":
			return result("the role change");

		case "DirectMessage":
			return {
				...result("the direct message"),
				[`${prefix}message.id`]: {
					type: "string",
					description: "The ID of the sent message, or empty when it failed.",
					example: "345678901234567890",
					nullable: true
				}
			};

		case "ManageMessage":
			return result("the message change");

		case "EditMessage":
			return result("the edit");

		case "DeleteInfraction":
			return result("the deletion");

		case "SetNickname":
			return result("the nickname change");

		case "Timeout":
			return result("the timeout");

		case "UpdateInfraction":
			return {
				...result("the update"),
				...prefixDefinitions(`${prefix}infraction.`, InfractionDetailDefinitions, true)
			};

		case "Lookup":
		case "Recall":
			return {
				[`${prefix}found`]: {
					type: "boolean",
					description:
						step.type === "Lookup"
							? "Whether the table has the key."
							: "Whether a value is stored.",
					example: true
				},
				...(step.type === "Lookup"
					? {
							[`${prefix}key`]: {
								type: "string",
								description:
									"The entry's key, which is useful when it was picked at random.",
								example: "rules",
								nullable: true
							}
						}
					: {}),
				[`${prefix}value`]: {
					type: "string",
					description:
						step.type === "Lookup"
							? "The entry's value, or empty when missing."
							: "The stored value as text, or empty when none is stored.",
					example: "A value",
					nullable: true
				}
			};

		case "Prompt": {
			const fields = new Set(
				step.choices.flatMap(
					choice => choice.form?.fields.map(field => field.name) ?? []
				)
			);

			return {
				[`${prefix}choice`]: {
					type: "string",
					description:
						"The value of the button that was pressed, or the first option chosen.",
					example: step.choices[0]?.value ?? "confirm"
				},
				[`${prefix}choices`]: createTextListDefinition(
					"The values of every option chosen in a menu, or the pressed button's value."
				),
				[`${prefix}session`]: {
					type: "string",
					description: "An ID unique to this prompt, for keys such as votes.",
					example: "4f1c2a"
				},
				[`${prefix}choice.label`]: {
					type: "string",
					description: "The label of the button that was pressed.",
					example: step.choices[0]?.label ?? "Confirm"
				},
				...prefixDefinitions(`${prefix}user.`, MemberVariableDefinitions, false),
				...Object.fromEntries(
					[...fields].map(name => [
						`${prefix}form.${name}`,
						{
							type: "string",
							description: `The answer to the "${name}" field, or empty when the button had no form.`,
							example: "An answer",
							nullable: true
						}
					])
				)
			};
		}

		case "Leaderboard":
			return {
				[`${prefix}count`]: {
					type: "number",
					description: "How many members are ranked.",
					example: 3
				},
				[`${prefix}entries`]: {
					type: "collection",
					description: "The ranked members, best first.",
					items: LeaderboardEntryDefinitions,
					example: [createResponseVariableExample(LeaderboardEntryDefinitions)]
				}
			};

		default:
			return {};
	}
}

/**
 * Whether steps, or the steps nested in them, include a prompt.
 */
function containsPrompt(steps: readonly CustomCommandStep[]): boolean {
	return steps.some(
		step =>
			step.type === "Prompt" ||
			nestedStepLists(step).some(([, nested]) => containsPrompt(nested))
	);
}

/**
 * The fields of each leaderboard entry.
 */
const LeaderboardEntryDefinitions = {
	rank: { type: "number", description: "The member's place, starting at 1.", example: 1 },
	user_id: { type: "string", description: "The member's ID.", example: "123456789012345678" },
	user_mention: {
		type: "string",
		description: "A mention of the member.",
		example: "<@123456789012345678>"
	},
	value: { type: "string", description: "The member's stored value.", example: "12" }
} as const satisfies ResponseVariableDefinitions;

/**
 * Checks a custom command and compiles it into a runnable plan.
 *
 * @param command The parsed command.
 * @returns The plan, every problem found, and the variables available to each step.
 */
export function analyzeCustomCommand(command: CustomCommand): CustomCommandAnalysis {
	const analyzer = new CommandAnalyzer();
	const scope: Definitions = { ...CustomCommandBaseVariableDefinitions };

	analyzer.checkArguments(command.arguments);
	analyzer.checkMessages(command);
	for (const argument of command.arguments)
		Object.assign(scope, createArgumentVariables(argument));

	const { steps } = analyzer.compileSteps(command.steps, scope, ["steps"], 0);

	return {
		steps: analyzer.diagnostics.length ? null : steps,
		diagnostics: analyzer.diagnostics,
		scopes: analyzer.scopes
	};
}

/**
 * Converts a variable definition to the type expressions see.
 *
 * @param definition The variable definition.
 * @returns Its expression type.
 */
export function toExpressionType(definition: ResponseVariableDefinition): ExpressionType {
	if (definition.type === "collection")
		return { base: isTextList(definition) ? "list" : "collection", nullable: false };

	return { base: definition.type, nullable: definition.nullable === true };
}

/**
 * The fields of each item of a list of text, as For each steps see them.
 */
export const TextListItemDefinitions = {
	value: { type: "string", description: "The item's text.", example: "item" }
} as const satisfies ResponseVariableDefinitions;

/**
 * Describes a list of text as a variable.
 *
 * @param description What the list holds.
 * @returns The list's definition.
 */
export function createTextListDefinition(description: string): ResponseVariableDefinition {
	return {
		type: "collection",
		description,
		items: TextListItemDefinitions,
		example: [{ value: "item" }]
	} as ResponseVariableDefinition;
}

/**
 * Whether a list variable holds plain text, which list functions work with.
 *
 * @param definition A list variable's definition.
 * @returns True when each item is only its text.
 */
export function isTextList(definition: ResponseVariableDefinition): boolean {
	if (definition.type !== "collection") return false;

	const fields = Object.keys(definition.items ?? {});
	return fields.length === 1 && fields[0] === "value";
}

/**
 * Creates an expression scope over variable definitions.
 *
 * @param definitions The available variables.
 * @returns A scope that resolves their types.
 */
export function createExpressionScope(definitions: ResponseVariableDefinitions): ExpressionScope {
	return {
		resolve: name =>
			Object.hasOwn(definitions, name) ? toExpressionType(definitions[name]!) : undefined
	};
}

/**
 * Copies definitions under a new prefix, optionally making them nullable.
 */
function prefixDefinitions(
	prefix: string,
	definitions: ResponseVariableDefinitions,
	nullable: boolean
): Definitions {
	return Object.fromEntries(
		Object.entries(definitions).map(([name, definition]) => [
			prefix + name,
			nullable && definition.type !== "collection"
				? ({ ...definition, nullable: true } as ResponseVariableDefinition)
				: definition
		])
	);
}

/**
 * Walks a command's steps, tracking which variables exist on each path.
 */
class CommandAnalyzer {
	/**
	 * Every problem found so far.
	 */
	public readonly diagnostics: CustomCommandDiagnostic[] = [];

	/**
	 * The variables available before each step.
	 */
	public readonly scopes = new Map<string, ResponseVariableDefinitions>();

	/**
	 * The step IDs seen so far, to reject duplicates.
	 */
	private readonly _ids = new Set<string>();

	/**
	 * The types assigned to each `vars.` name, to keep one name to one type.
	 */
	private readonly _variableTypes = new Map<string, string>();

	/**
	 * The number of steps seen so far.
	 */
	private _count = 0;

	/**
	 * Checks rules that span several arguments.
	 *
	 * @param args The command's arguments.
	 */
	public checkArguments(args: readonly CustomCommandArgument[]): void {
		const names = new Set<string>();
		const shorts = new Set<string>();
		let hasOptional = false;
		let hasText = false;

		args.forEach((argument, index) => {
			const path = ["arguments", index];

			if (names.has(argument.name))
				this._report([...path, "name"], `"${argument.name}" is already an argument.`);
			names.add(argument.name);

			if (argument.short !== null) {
				if (shorts.has(argument.short))
					this._report([...path, "short"], `-${argument.short} is already used.`);
				shorts.add(argument.short);
			}

			if (argument.required && hasOptional)
				this._report(
					[...path, "required"],
					"Required arguments must come before optional ones."
				);
			if (!argument.required) hasOptional = true;

			if (argument.flag) return;

			if (hasText)
				this._report(
					path,
					"A rest-of-message argument must be the last positional argument."
				);
			if (argument.type === "text") hasText = true;
		});
	}

	/**
	 * Checks the messages that replace Repaint's defaults.
	 *
	 * @param command The command.
	 */
	public checkMessages(command: CustomCommand): void {
		const check = (
			kind: CustomCommandMessageKind,
			message: CustomCommandMessage,
			path: CustomCommandPath
		): void => {
			if (message === null) return;

			if ("response" in message) {
				if (!isCustomCommandMessageResponse(kind, message.response))
					this._report(
						[...path, "response"],
						"This response doesn't exist or needs details this message can't give it."
					);
				return;
			}

			try {
				compileCustomCommandMessage(kind, message.template);
			} catch (error) {
				if (!(error instanceof ResponseTemplateCompilationError)) throw error;

				this._report(
					[...path, "template", ...error.path],
					describeTemplateError(error.message)
				);
			}
		};

		command.arguments.forEach((argument, index) => {
			const path = ["arguments", index, "messages"];
			check("missing", argument.messages.missing, [...path, "missing"]);
			check("invalid", argument.messages.invalid, [...path, "invalid"]);
		});

		for (const kind of [
			"cooldown",
			"failed",
			"done",
			"denied",
			"expired",
			"not_allowed",
			"already_pressed"
		] as const)
			check(kind, command.messages[kind], ["messages", kind]);
	}

	/**
	 * Compiles a list of steps that share one path.
	 *
	 * @param steps The steps.
	 * @param scope The variables available before the first step; extended in place.
	 * @param path The path of the list.
	 * @param depth How deeply the list is nested.
	 * @returns The compiled steps and whether the list always stops the command.
	 */
	public compileSteps(
		steps: readonly CustomCommandStep[],
		scope: Definitions,
		path: CustomCommandPath,
		depth: number
	): { steps: CompiledCustomCommandStep[]; terminates: boolean } {
		const compiled: CompiledCustomCommandStep[] = [];
		let terminates = false;

		if (depth > MaximumCustomCommandDepth)
			this._report(
				path,
				`Steps can nest at most ${MaximumCustomCommandDepth} levels deep.`
			);

		steps.forEach((step, index) => {
			const stepPath = [...path, index];

			if (terminates) {
				this._report(
					stepPath,
					"This step never runs, because the command always stops before it."
				);
				return;
			}

			if (++this._count === MaximumCustomCommandSteps + 1)
				this._report(
					stepPath,
					`Commands can have at most ${MaximumCustomCommandSteps} steps.`
				);

			this.scopes.set(stepPath.join("."), { ...scope });

			const result = this._compileStep(step, scope, stepPath, depth);
			if (result.step) compiled.push(result.step);
			terminates = result.terminates;
		});

		// The position after the last step, where the editor adds new steps.
		this.scopes.set([...path, steps.length].join("."), { ...scope });

		return { steps: compiled, terminates };
	}

	/**
	 * Compiles one step and adds its outputs to the scope.
	 */
	private _compileStep(
		step: CustomCommandStep,
		scope: Definitions,
		path: CustomCommandPath,
		depth: number
	): { step: CompiledCustomCommandStep | null; terminates: boolean } {
		if (step.id !== null) {
			if (this._ids.has(step.id))
				this._report([...path, "id"], `Another step is already named "${step.id}".`);
			this._ids.add(step.id);
		}

		const compiled = this._compileStepFields(step, scope, path, depth);

		if (step.id !== null && !["If", "Switch", "Prompt"].includes(step.type))
			Object.assign(
				scope,
				createStepOutputVariables(step as CustomCommandStep & { id: string })
			);

		return compiled;
	}

	/**
	 * Compiles a step's expressions, messages, and branches.
	 */
	private _compileStepFields(
		step: CustomCommandStep,
		scope: Definitions,
		path: CustomCommandPath,
		depth: number
	): { step: CompiledCustomCommandStep | null; terminates: boolean } {
		const done = (compiled: CompiledCustomCommandStep | null, terminates = false) => ({
			step: compiled,
			terminates
		});

		switch (step.type) {
			case "Reply":
			case "Fail": {
				const response = this._template(step.template, scope, [...path, "template"]);
				return done(
					response &&
						({
							type: step.type,
							source: step,
							response
						} as CompiledCustomCommandStep),
					step.type === "Fail"
				);
			}

			case "SendMessage": {
				const channel = this._expression(
					step.channel,
					scope,
					[...path, "channel"],
					"id"
				);
				const response = this._template(step.template, scope, [...path, "template"]);
				return done(
					channel && response && { type: step.type, source: step, channel, response }
				);
			}

			case "Stop":
				return done({ type: "Stop", source: step }, true);

			case "SetVariable":
				return done(this._setVariable(step, scope, path));

			case "If":
				return this._compileIf(step, scope, path, depth);

			case "Switch":
				return this._compileSwitch(step, scope, path, depth);

			case "GetMember":
			case "GetInfractions":
			case "AddRoles":
			case "RemoveRoles": {
				const user = this._expression(step.user, scope, [...path, "user"], "id");
				return done(
					user &&
						({ type: step.type, source: step, user } as CompiledCustomCommandStep)
				);
			}

			case "Punish": {
				const user = this._expression(step.user, scope, [...path, "user"], "id");
				const reason = this._text(step.reason, scope, [...path, "reason"]);
				const duration = this._text(step.duration, scope, [...path, "duration"]);

				if (["Kick", "Unmute", "Unban"].includes(step.action) && step.duration.trim())
					this._report(
						[...path, "duration"],
						`${step.action} doesn't take a duration.`
					);

				return done(
					user &&
						reason &&
						duration && { type: "Punish", source: step, user, reason, duration }
				);
			}

			case "Prompt":
				return this._compilePrompt(step, scope, path, depth);

			case "Schedule": {
				// Scheduled steps run later on their own, so they don't change this run's variables.
				const result = this.compileSteps(
					step.steps,
					{ ...scope },
					[...path, "steps"],
					depth + 1
				);
				return done(this._generic(step, scope, path, {}, [], null, [result.steps]));
			}

			case "ForEach":
				return done(this._compileForEach(step, scope, path, depth));

			case "Repeat":
				return done(this._compileRepeat(step, scope, path, depth));

			case "Lookup":
				if (!step.random && !step.key.trim())
					this._report(
						[...path, "key"],
						"Enter the key to look up, or pick an entry at random."
					);
				return done(this._compileSimple(step, scope, path));

			case "Remember": {
				const compiled = this._compileSimple(step, scope, path);
				const value =
					compiled && "expressions" in compiled
						? compiled.expressions.value
						: undefined;
				if (
					step.operation === "add" &&
					value &&
					(value.type.base !== "number" || value.type.nullable)
				)
					this._report(
						[...path, "value"],
						"Adding needs a number. Use coalesce(value, 0) for values that may be empty."
					);
				return done(compiled);
			}

			default:
				return done(this._compileSimple(step, scope, path));
		}
	}

	/**
	 * Compiles a step with no branches into the shared shape.
	 */
	private _compileSimple(
		step: CustomCommandStep,
		scope: Definitions,
		path: CustomCommandPath
	): CompiledCustomCommandStep | null {
		const fields: Record<
			GenericStepType,
			{
				ids?: string[];
				recordIds?: string[];
				values?: string[];
				texts?: string[];
				template?: boolean;
			}
		> = {
			DirectMessage: { ids: ["user"], template: true },
			ManageMessage: { ids: ["channel", "message"] },
			UpdateInfraction: { recordIds: ["infraction"], texts: ["reason", "duration"] },
			DeleteInfraction: { recordIds: ["infraction"] },
			SetNickname: { ids: ["user"], texts: ["nickname"] },
			Timeout: { ids: ["user"], texts: ["duration"] },
			Wait: {},
			EditMessage: { ids: ["channel", "message"], template: true },
			Lookup: { texts: ["key"] },
			Leaderboard: { texts: ["key"] },
			Repeat: {},
			Remember: { ids: ["user"], texts: ["key"], values: ["value"] },
			Recall: { ids: ["user"], texts: ["key"] },
			Forget: { ids: ["user"], texts: ["key"] },
			Prompt: {},
			Schedule: {},
			ForEach: {}
		};
		const plan = fields[step.type as GenericStepType];
		const source = step as unknown as Record<string, unknown>;

		return this._generic(
			step,
			scope,
			path,
			Object.fromEntries([
				...(plan.ids ?? []).map(field => [field, "id"] as const),
				...(plan.recordIds ?? []).map(field => [field, "recordId"] as const),
				...(plan.values ?? []).map(field => [field, "value"] as const)
			]),
			plan.texts ?? [],
			plan.template ? (source.template as ResponseTemplate) : null,
			[]
		);
	}

	/**
	 * Compiles a step's expressions, texts, and message into the shared shape.
	 *
	 * @returns The compiled step, or null when a field has a problem.
	 */
	private _generic(
		step: CustomCommandStep,
		scope: Definitions,
		path: CustomCommandPath,
		expressionFields: Record<string, "id" | "recordId" | "value">,
		textFields: readonly string[],
		template: ResponseTemplate | null,
		branches: readonly (readonly CompiledCustomCommandStep[])[]
	): CompiledCustomCommandStep | null {
		const source = step as unknown as Record<string, unknown>;
		const expressions: Record<string, CompiledExpression> = {};
		const texts: Record<string, CompiledResponse> = {};
		let isValid = true;

		for (const [field, kind] of Object.entries(expressionFields)) {
			const expression = this._expression(
				String(source[field] ?? ""),
				scope,
				[...path, field],
				kind === "value" ? undefined : kind
			);

			if (
				expression &&
				kind === "value" &&
				(expression.type.base === "collection" || expression.type.base === "list")
			) {
				this._report(
					[...path, field],
					"Lists can't be stored. Store a single value, or join() a list into text."
				);
				isValid = false;
			}

			if (expression) expressions[field] = expression;
			else isValid = false;
		}

		for (const field of textFields) {
			const text = this._text(String(source[field] ?? ""), scope, [...path, field]);
			if (text) texts[field] = text;
			else isValid = false;
		}

		const response = template ? this._template(template, scope, [...path, "template"]) : null;
		if (template && !response) isValid = false;

		return isValid
			? {
					type: step.type as GenericStepType,
					source: step,
					expressions,
					texts,
					response,
					branches
				}
			: null;
	}

	/**
	 * Compiles a Prompt step and merges the variables of its choices.
	 */
	private _compilePrompt(
		step: CustomCommandStep & { type: "Prompt" },
		scope: Definitions,
		path: CustomCommandPath,
		depth: number
	): { step: CompiledCustomCommandStep | null; terminates: boolean } {
		// The prompt's results exist in its buttons' branches.
		const outputs =
			step.id !== null
				? createStepOutputVariables(step as CustomCommandStep & { id: string })
				: {};

		const values = new Set<string>();
		const choices: { scope: Definitions; terminates: boolean }[] = [];
		const compiled = step.choices.map((choice, index) => {
			if (values.has(choice.value))
				this._report(
					[...path, "choices", index, "value"],
					`Another button already uses "${choice.value}".`
				);
			values.add(choice.value);

			const names = new Set<string>();
			choice.form?.fields.forEach((field, position) => {
				if (names.has(field.name))
					this._report(
						[...path, "choices", index, "form", "fields", position, "name"],
						`"${field.name}" is already a field.`
					);
				names.add(field.name);
			});

			const branchScope = { ...scope, ...outputs };
			const result = this.compileSteps(
				choice.steps,
				branchScope,
				[...path, "choices", index, "steps"],
				depth + 1
			);
			choices.push({ scope: branchScope, terminates: result.terminates });

			return result.steps;
		});

		// The steps for when it expires know the prompt's session, for keys such as votes.
		const sessionName = `steps.${step.id}.session`;
		const expiredScope: Definitions =
			step.id !== null && outputs[sessionName]
				? { ...scope, [sessionName]: outputs[sessionName] }
				: { ...scope };
		const expired = this.compileSteps(
			step.expired,
			expiredScope,
			[...path, "expired"],
			depth + 1
		);

		// A prompt pressed once continues after its button's branch. A prompt pressed many times
		// runs each press on its own and continues once it expires.
		const isOnce = step.presses === "once";
		const continuing = isOnce
			? choices
			: [{ scope: expiredScope, terminates: expired.terminates }];
		mergeBranches(scope, continuing);

		if (step.input === "menu") this._checkMenu(step, path);
		else if (Math.ceil(step.choices.length / step.columns) > 5)
			this._report(
				[...path, "columns"],
				"Discord shows at most 5 rows of buttons. Put more buttons in each row."
			);

		const result = this._generic(
			step,
			scope,
			path,
			step.allowed === "member" ? { allowed_user: "id" } : {},
			[],
			step.template,
			[...compiled, expired.steps]
		);

		// Labels can show variables, and a condition can grey a button out.
		let isValid = result !== null;
		const expressions: Record<string, CompiledExpression> = {};
		const texts: Record<string, CompiledResponse> = {};
		step.choices.forEach((choice, index) => {
			const label = this._text(choice.label, scope, [...path, "choices", index, "label"]);
			const disabled = this._expression(choice.disabled || "false", scope, [
				...path,
				"choices",
				index,
				"disabled"
			]);
			if (label) texts[`choices.${index}.label`] = label;
			else isValid = false;

			// A menu option's description can show variables too.
			if (choice.description.trim()) {
				const description = this._text(choice.description, scope, [
					...path,
					"choices",
					index,
					"description"
				]);
				if (description) texts[`choices.${index}.description`] = description;
				else isValid = false;
			}
			if (disabled) expressions[`choices.${index}.disabled`] = disabled;
			else isValid = false;
		});

		return {
			step:
				isValid && result && "expressions" in result
					? {
							...result,
							expressions: { ...result.expressions, ...expressions },
							texts: { ...result.texts, ...texts }
						}
					: null,
			terminates: continuing.every(branch => branch.terminates)
		};
	}

	/**
	 * Checks the settings only a menu prompt has.
	 */
	private _checkMenu(
		step: CustomCommandStep & { type: "Prompt" },
		path: CustomCommandPath
	): void {
		if (step.min_choices > step.max_choices)
			this._report([...path, "min_choices"], "The minimum can't be above the maximum.");
		if (step.max_choices > step.choices.length)
			this._report(
				[...path, "max_choices"],
				`The menu has ${step.choices.length} option(s), so members can't choose more.`
			);

		step.choices.forEach((choice, index) => {
			if (choice.form)
				this._report(
					[...path, "choices", index, "form"],
					"Menu options can't open forms. Use buttons for that."
				);
			if (choice.disabled.trim())
				this._report(
					[...path, "choices", index, "disabled"],
					"Menu options can't be greyed out. Use buttons for that."
				);

			// Each chosen option's steps run in turn, so none of them can pause for another prompt.
			if (step.max_choices > 1 && containsPrompt(choice.steps))
				this._report(
					[...path, "choices", index, "steps"],
					"When members can choose several options, the options' steps can't ask with another prompt. Put it after the menu."
				);
		});
	}

	/**
	 * Compiles a Repeat step: its steps run while the condition holds, and anything they set may
	 * be empty afterwards, since they may not run at all.
	 */
	private _compileRepeat(
		step: CustomCommandStep & { type: "Repeat" },
		scope: Definitions,
		path: CustomCommandPath,
		depth: number
	): CompiledCustomCommandStep | null {
		const condition = this._expression(step.condition, scope, [...path, "condition"]);
		const inner: Definitions = { ...scope };
		const result = this.compileSteps(step.steps, inner, [...path, "steps"], depth + 1);

		mergeBranches(scope, [
			{ scope: inner, terminates: result.terminates },
			{ scope: { ...scope }, terminates: false }
		]);

		if (!condition) return null;
		return {
			type: "Repeat",
			source: step,
			expressions: { condition },
			texts: {},
			response: null,
			branches: [result.steps]
		};
	}

	/**
	 * Compiles a For Each step: its steps see the item's fields, and anything they set may be
	 * empty afterwards, since the list can be empty.
	 */
	private _compileForEach(
		step: CustomCommandStep & { type: "ForEach" },
		scope: Definitions,
		path: CustomCommandPath,
		depth: number
	): CompiledCustomCommandStep | null {
		const list = scope[step.list];
		if (!list || list.type !== "collection") {
			this._report([...path, "list"], `"${step.list}" isn't a list available here.`);
			return null;
		}

		const inner: Definitions = {
			...scope,
			...prefixDefinitions(`${step.as}.`, list.items, false)
		};
		const result = this.compileSteps(step.steps, inner, [...path, "steps"], depth + 1);

		for (const name of Object.keys(list.items)) delete inner[`${step.as}.${name}`];
		mergeBranches(scope, [
			{ scope: inner, terminates: result.terminates },
			{ scope: { ...scope }, terminates: false }
		]);

		return this._generic(step, scope, path, {}, [], null, [result.steps]);
	}

	/**
	 * Compiles a Set Variable step and declares its variable.
	 */
	private _setVariable(
		step: CustomCommandStep & { type: "SetVariable" },
		scope: Definitions,
		path: CustomCommandPath
	): CompiledCustomCommandStep | null {
		const value = this._expression(step.value, scope, [...path, "value"]);
		if (!value) return null;

		const { base, nullable } = value.type;
		if (base === "collection") {
			this._report(
				[...path, "value"],
				"Variables can hold lists of text, but not lists from steps. Use For each on the step's list."
			);
			return null;
		}

		const type = base === "null" ? "string" : base;
		const name = `vars.${step.name}`;
		const previous = this._variableTypes.get(name);

		if (previous !== undefined && previous !== type) {
			this._report(
				[...path, "value"],
				`${name} was set to ${describeExpressionType({ base: previous as never, nullable: false })} earlier, so it can't hold ${describeExpressionType(value.type)} here.`
			);
			return null;
		}

		this._variableTypes.set(name, type);
		scope[name] =
			type === "list"
				? createTextListDefinition(`The list set by the "${step.name}" variable step.`)
				: ({
						type,
						description: `The value set by the "${step.name}" variable step.`,
						example: type === "number" ? 1 : type === "boolean" ? true : "value",
						nullable: nullable || base === "null"
					} as ResponseVariableDefinition);

		return { type: "SetVariable", source: step, value };
	}

	/**
	 * Compiles an If step and merges the variables of its branches.
	 */
	private _compileIf(
		step: CustomCommandStep & { type: "If" },
		scope: Definitions,
		path: CustomCommandPath,
		depth: number
	): { step: CompiledCustomCommandStep | null; terminates: boolean } {
		const condition = this._expression(step.condition, scope, [...path, "condition"]);
		const thenScope = { ...scope };
		const elseScope = { ...scope };
		const thenResult = this.compileSteps(step.then, thenScope, [...path, "then"], depth + 1);
		const elseResult = this.compileSteps(step.else, elseScope, [...path, "else"], depth + 1);

		mergeBranches(scope, [
			{ scope: thenScope, terminates: thenResult.terminates },
			{ scope: elseScope, terminates: elseResult.terminates }
		]);

		return {
			step: condition && {
				type: "If",
				source: step,
				condition,
				// oxlint-disable-next-line unicorn/no-thenable -- A branch is a list of steps.
				then: thenResult.steps,
				else: elseResult.steps
			},
			terminates: thenResult.terminates && elseResult.terminates
		};
	}

	/**
	 * Compiles a Switch step and merges the variables of its branches.
	 */
	private _compileSwitch(
		step: CustomCommandStep & { type: "Switch" },
		scope: Definitions,
		path: CustomCommandPath,
		depth: number
	): { step: CompiledCustomCommandStep | null; terminates: boolean } {
		const value = this._expression(step.value, scope, [...path, "value"]);
		const branches: { scope: Definitions; terminates: boolean }[] = [];
		const seen = new Set<string | number | boolean>();

		const cases = step.cases.map((entry, index) => {
			const casePath = [...path, "cases", index];

			entry.values.forEach((candidate, position) => {
				if (seen.has(candidate))
					this._report(
						[...casePath, "values", position],
						`${JSON.stringify(candidate)} is already a case.`
					);
				seen.add(candidate);

				if (value && value.type.base !== "null" && typeof candidate !== value.type.base)
					this._report(
						[...casePath, "values", position],
						`This value is never matched, since the switch value is ${describeExpressionType(value.type)}.`
					);
			});

			const caseScope = { ...scope };
			const result = this.compileSteps(
				entry.steps,
				caseScope,
				[...casePath, "steps"],
				depth + 1
			);
			branches.push({ scope: caseScope, terminates: result.terminates });

			return { values: entry.values, steps: result.steps };
		});

		const defaultScope = { ...scope };
		const defaultResult = this.compileSteps(
			step.default,
			defaultScope,
			[...path, "default"],
			depth + 1
		);
		branches.push({ scope: defaultScope, terminates: defaultResult.terminates });

		mergeBranches(scope, branches);

		return {
			step: value && {
				type: "Switch",
				source: step,
				value,
				cases,
				default: defaultResult.steps
			},
			terminates: branches.every(branch => branch.terminates)
		};
	}

	/**
	 * Compiles an expression, reporting problems at its path.
	 */
	private _expression(
		source: string,
		scope: Definitions,
		path: CustomCommandPath,
		expected?: "id" | "recordId"
	): CompiledExpression | null {
		try {
			const expression = compileExpression(source, createExpressionScope(scope));
			// Discord IDs are text; Repaint's own record IDs, such as an infraction's, are numbers.
			const allowed = expected === "recordId" ? ["number", "null"] : ["string", "null"];

			if (expected && !allowed.includes(expression.type.base)) {
				this._report(
					path,
					`This needs an ID, not ${describeExpressionType(expression.type)}.`
				);
				return null;
			}

			return expression;
		} catch (error) {
			if (!(error instanceof ExpressionError)) throw error;

			this._report(path, error.message);
			return null;
		}
	}

	/**
	 * Compiles a message template, reporting problems at its path.
	 */
	private _template(
		template: ResponseTemplate,
		scope: Definitions,
		path: CustomCommandPath
	): CompiledResponse | null {
		try {
			return compileResponse("normal", scope, template);
		} catch (error) {
			if (!(error instanceof ResponseTemplateCompilationError)) throw error;

			this._report([...path, ...error.path], describeTemplateError(error.message));
			return null;
		}
	}

	/**
	 * Compiles interpolated text, such as a reason, as a one-field message.
	 */
	private _text(
		text: string,
		scope: Definitions,
		path: CustomCommandPath
	): CompiledResponse | null {
		try {
			return compileResponse("normal", scope, { content: text });
		} catch (error) {
			if (!(error instanceof ResponseTemplateCompilationError)) throw error;

			this._report(path, describeTemplateError(error.message));
			return null;
		}
	}

	/**
	 * Records a problem.
	 */
	private _report(path: CustomCommandPath, message: string): void {
		this.diagnostics.push({ path, message });
	}
}

/**
 * Merges the variables of branches into the scope after them. A variable set on every branch
 * that continues stays as it is; one set on only some becomes nullable, since it may be empty.
 * Branches that always stop are ignored, since nothing after the block runs on them.
 *
 * @param scope The scope before the block; updated in place.
 * @param branches Each branch's resulting scope and whether it always stops.
 */
function mergeBranches(
	scope: Definitions,
	branches: readonly { scope: Definitions; terminates: boolean }[]
): void {
	const continuing = branches.filter(branch => !branch.terminates);
	const names = new Set(continuing.flatMap(branch => Object.keys(branch.scope)));

	for (const name of names) {
		if (Object.hasOwn(scope, name)) {
			// A name reassigned in a branch keeps the widest nullability.
			const isNullable = continuing.some(branch => {
				const definition = branch.scope[name];
				return definition?.type !== "collection" && definition?.nullable === true;
			});
			const definition = scope[name]!;
			if (isNullable && definition.type !== "collection")
				scope[name] = { ...definition, nullable: true } as ResponseVariableDefinition;
			continue;
		}

		const definitions = continuing.map(branch => branch.scope[name]);
		const [first] = definitions.filter(definition => definition !== undefined);
		if (!first) continue;

		const isSameType = definitions.every(
			definition => definition === undefined || definition.type === first.type
		);
		if (!isSameType) continue;

		const isEverywhere = definitions.every(definition => definition !== undefined);
		const isNullable = definitions.some(
			definition =>
				definition === undefined ||
				(definition.type !== "collection" && definition.nullable)
		);

		scope[name] =
			first.type === "collection" || (isEverywhere && !isNullable)
				? first
				: ({ ...first, nullable: true } as ResponseVariableDefinition);
	}
}

/**
 * Compiles a message that replaces one of Repaint's defaults.
 *
 * @param kind The message.
 * @param template The replacement message.
 * @returns The compiled message.
 * @throws A ResponseTemplateCompilationError when the message uses unavailable variables.
 */
export function compileCustomCommandMessage(
	kind: CustomCommandMessageKind,
	template: ResponseTemplate
): CompiledResponse {
	return compileResponse(
		kind === "done" ? "normal" : "error",
		CustomCommandMessageVariables[kind],
		template
	);
}

/**
 * Rewords the response compiler's messages for command authors.
 *
 * @param message The compiler's message.
 * @returns The message in the editor's wording.
 */
function describeTemplateError(message: string): string {
	const unknown = /^Unknown response variable "(.+)".$/.exec(message);
	return unknown ? `"${unknown[1]}" isn't available here.` : message;
}
