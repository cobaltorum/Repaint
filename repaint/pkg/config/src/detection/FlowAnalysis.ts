import type { ResponseVariableDefinition, ResponseVariableDefinitions } from "@repaint/responses";

import {
	compileExpression,
	ExpressionError,
	type CompiledExpression,
	type ExpressionScope,
	type ExpressionType
} from "../custom-commands/Expressions.js";
import {
	isFlowAction,
	MAX_FLOW_DEPTH,
	MAX_FLOW_STEPS,
	type FlowActionStep,
	type FlowStep
} from "./Steps.js";
import {
	CASE_VARIABLE_DEFINITIONS,
	MEMBER_VARIABLE_DEFINITIONS,
	SIGNAL_VARIABLE_DEFINITIONS
} from "./Variables.js";

/**
 * A path into a flow, such as `["levels", 0, "steps", 1, "condition"]`.
 */
export type FlowPath = readonly (string | number)[];

/**
 * A problem that keeps a flow from being saved.
 */
export interface FlowDiagnostic {
	/** Where it is. */
	readonly path: FlowPath;

	/** What's wrong, in words. */
	readonly message: string;
}

/**
 * A step ready to run.
 */
export type CompiledFlowStep =
	| {
			readonly type: "If";
			readonly condition: CompiledExpression;
			readonly then: readonly CompiledFlowStep[];
			readonly else: readonly CompiledFlowStep[];
	  }
	| {
			readonly type: "Switch";
			readonly value: CompiledExpression;
			readonly cases: readonly {
				readonly values: readonly (string | number | boolean)[];
				readonly steps: readonly CompiledFlowStep[];
			}[];
			readonly default: readonly CompiledFlowStep[];
	  }
	| {
			readonly type: "SetVariable";
			/** The variable's full name, `vars.<name>`. */
			readonly name: string;
			readonly value: CompiledExpression;
	  }
	| { readonly type: "Stop" }
	| { readonly type: "Ignore" }
	| { readonly type: "Close" }
	| { readonly type: "Escalate" }
	| { readonly type: "Route"; readonly flow: string }
	| { readonly type: "Action"; readonly action: FlowActionStep };

/**
 * What analyzing a flow's steps found.
 */
export interface FlowAnalysis {
	/** The steps that run as a signal arrives, ready to run. */
	readonly arrival: readonly CompiledFlowStep[];

	/** Each level's steps, ready to run, in the levels' order. */
	readonly levels: readonly (readonly CompiledFlowStep[])[];

	/** The steps that run on each verdict. */
	readonly verdicts: {
		readonly confirmed: readonly CompiledFlowStep[];
		readonly false_positive: readonly CompiledFlowStep[];
	};

	/** Every problem found. */
	readonly diagnostics: readonly FlowDiagnostic[];

	/**
	 * The variables available before each step, by its path joined with dots, and at the end of
	 * each list, where the editor adds steps.
	 */
	readonly scopes: ReadonlyMap<string, ResponseVariableDefinitions>;

	/** Every variable any step reads. */
	readonly reads: ReadonlySet<string>;

	/** Every Route step, with where it is. */
	readonly routes: readonly FlowRoute[];
}

/**
 * One Route step.
 */
export interface FlowRoute {
	/** The flow it moves to. */
	readonly flow: string;

	/** Whether it moves a signal as it arrives, or a case at a level. */
	readonly place: "arrival" | "level";

	/** Where it is in its flow. */
	readonly path: FlowPath;
}

/**
 * The parts of a flow that hold steps.
 */
export interface SteppedFlow {
	/** The steps that run as a signal arrives. */
	readonly on_signal?: readonly FlowStep[];

	/** The steps that run when a moderator gives a verdict. */
	readonly on_review?: {
		readonly confirmed: readonly FlowStep[];
		readonly false_positive: readonly FlowStep[];
	};

	/** Its levels. */
	readonly levels: readonly { readonly steps: readonly FlowStep[] }[];
}

/**
 * Analyses kept for as long as each flow object lives, since the same settings are read for
 * every signal.
 */
const ANALYSES = new WeakMap<SteppedFlow, FlowAnalysis>();

/**
 * Where steps are: as a signal arrives, in a score level, or on a moderator's verdict.
 */
type Place = "arrival" | "level" | "verdict";

/**
 * What's known where a list of steps starts.
 */
interface Position {
	/** Where the steps are. */
	readonly place: Place;

	/** The variables set by then. Extended as steps set more. */
	readonly scope: Map<string, ResponseVariableDefinition>;

	/** The kinds of action some path may already have taken. Extended as steps take more. */
	readonly taken: Set<string>;

	/** Where the list is. */
	readonly path: FlowPath;

	/** How deep it's nested. */
	readonly depth: number;
}

/**
 * A list of steps compiled.
 */
interface CompiledList {
	/** The steps, ready to run. */
	readonly steps: CompiledFlowStep[];

	/** Whether every path through it stops. */
	readonly stops: boolean;
}

/**
 * Analyzes a flow's steps: detection's own analyzer, since the custom command one is built around
 * arguments, replies, and the member running the command.
 *
 * @param flow The flow.
 * @returns Its steps ready to run, every problem found, and each step's variables.
 */
export function analyzeFlow(flow: SteppedFlow): FlowAnalysis {
	const known = ANALYSES.get(flow);

	if (known) return known;

	const analyzer = new FlowAnalyzer();
	const arriving = { ...SIGNAL_VARIABLE_DEFINITIONS, ...MEMBER_VARIABLE_DEFINITIONS };
	const compile = (
		steps: readonly FlowStep[],
		place: Place,
		definitions: ResponseVariableDefinitions,
		path: FlowPath
	): CompiledFlowStep[] =>
		analyzer.compile(steps, {
			place,
			scope: new Map(Object.entries(definitions)),
			taken: new Set(),
			path,
			depth: 0
		}).steps;
	const arrival = compile(flow.on_signal ?? [], "arrival", arriving, ["on_signal"]);
	const levels = flow.levels.map((level, index) =>
		compile(level.steps, "level", { ...arriving, ...CASE_VARIABLE_DEFINITIONS }, [
			"levels",
			index,
			"steps"
		])
	);
	const verdict = (name: "confirmed" | "false_positive"): CompiledFlowStep[] =>
		compile(
			flow.on_review?.[name] ?? [],
			"verdict",
			{ ...arriving, ...CASE_VARIABLE_DEFINITIONS },
			["on_review", name]
		);
	const analysis = {
		arrival,
		levels,
		verdicts: { confirmed: verdict("confirmed"), false_positive: verdict("false_positive") },
		diagnostics: analyzer.diagnostics,
		scopes: analyzer.scopes,
		reads: analyzer.reads,
		routes: analyzer.routes
	};

	ANALYSES.set(flow, analysis);

	return analysis;
}

/**
 * Checks and compiles a flow's step lists.
 */
class FlowAnalyzer {
	/**
	 * Every problem found.
	 */
	public readonly diagnostics: FlowDiagnostic[] = [];

	/**
	 * The variables available before each step.
	 */
	public readonly scopes = new Map<string, ResponseVariableDefinitions>();

	/**
	 * Every variable any step reads.
	 */
	public readonly reads = new Set<string>();

	/**
	 * Every Route step.
	 */
	public readonly routes: FlowRoute[] = [];

	/**
	 * The type each variable was first given, so a name means one thing.
	 */
	private readonly _types = new Map<string, string>();

	/**
	 * How many steps were read so far.
	 */
	private _count = 0;

	/**
	 * Compiles a list of steps.
	 *
	 * @param steps The steps.
	 * @param position What's known where it starts.
	 * @returns The compiled steps, and whether every path through them stops.
	 */
	public compile(steps: readonly FlowStep[], position: Position): CompiledList {
		const compiled: CompiledFlowStep[] = [];
		let stops = false;

		if (position.depth > MAX_FLOW_DEPTH)
			this._report(position.path, `Steps can nest at most ${MAX_FLOW_DEPTH} levels deep.`);

		steps.forEach((step, index) => {
			const path = [...position.path, index];

			if (stops) {
				this._report(path, "This step never runs, because the steps stop before it.");
				return;
			}

			this._count += 1;

			if (this._count === MAX_FLOW_STEPS + 1)
				this._report(path, `A flow can have at most ${MAX_FLOW_STEPS} steps.`);

			this.scopes.set(path.join("."), Object.fromEntries(position.scope));

			const result = this._step(step, { ...position, path });

			if (result.step) compiled.push(result.step);
			stops = result.stops;
		});

		this.scopes.set(
			[...position.path, steps.length].join("."),
			Object.fromEntries(position.scope)
		);

		return { steps: compiled, stops };
	}

	/**
	 * Compiles one step.
	 *
	 * @param step The step.
	 * @param position What's known where it is.
	 * @returns The compiled step, or null where it can't run, and whether it stops.
	 */
	private _step(
		step: FlowStep,
		position: Position
	): { step: CompiledFlowStep | null; stops: boolean } {
		const { path } = position;

		if (isFlowAction(step)) {
			const isTelling = step.type === "Notify" || step.type === "Log";

			if (position.place === "arrival")
				this._report(path, "Only score levels act. A signal arriving can't.");
			else if (position.place === "verdict" && !isTelling)
				this._report(
					path,
					"A verdict's steps only notify and log: what's done to a member belongs in a level, where moderators see it first."
				);
			else if (position.taken.has(actionKey(step)))
				this._report(
					path,
					"A level can act in each way only once on any path through it."
				);

			position.taken.add(actionKey(step));

			return { step: { type: "Action", action: step }, stops: false };
		}

		switch (step.type) {
			case "Stop":
				return { step: { type: "Stop" }, stops: true };

			case "Ignore":
				if (position.place !== "arrival")
					this._report(path, "Only a signal arriving can be ignored.");

				return { step: { type: "Ignore" }, stops: true };

			case "Escalate":
				if (position.place !== "level")
					this._report(path, "Only a case in a score level can be escalated.");
				else if (position.taken.has("Escalate"))
					this._report(path, "This path already escalates the case.");

				position.taken.add("Escalate");

				return { step: { type: "Escalate" }, stops: false };

			case "Close":
				if (position.place !== "level")
					this._report(path, "Only a case in a score level can be closed.");

				this._leaves(position, "Closing a case");

				return { step: { type: "Close" }, stops: true };

			case "Route":
				if (position.place === "verdict") {
					this._report(path, "A reviewed case can't be moved.");
				} else {
					if (position.place === "level") this._leaves(position, "Moving a case");

					this.routes.push({ flow: step.flow, place: position.place, path });
				}

				return { step: { type: "Route", flow: step.flow }, stops: true };

			case "SetVariable": {
				const value = this._expression(step.value, position.scope, [...path, "value"]);

				if (!value) return { step: null, stops: false };

				const name = `vars.${step.name}`;
				const before = this._types.get(name);

				if (before !== undefined && before !== value.type.base)
					this._report(
						[...path, "value"],
						`"${step.name}" already holds a different kind of value.`
					);

				this._types.set(name, value.type.base);
				position.scope.set(name, describeVariable(value.type));

				return { step: { type: "SetVariable", name, value }, stops: false };
			}

			case "If": {
				const condition = this._expression(step.condition, position.scope, [
					...path,
					"condition"
				]);
				const [then, otherwise] = this._branches(position, [
					[["then"], step.then],
					[["else"], step.else]
				]);

				return {
					step: condition
						? {
								type: "If",
								condition,
								// oxlint-disable-next-line unicorn/no-thenable -- A branch is a list of steps.
								then: then?.steps ?? [],
								else: otherwise?.steps ?? []
							}
						: null,
					stops: Boolean(then?.stops && otherwise?.stops)
				};
			}

			case "Switch": {
				const value = this._expression(step.value, position.scope, [...path, "value"]);
				const branches = this._branches(position, [
					...step.cases.map(
						(entry, index) => [["cases", index, "steps"], entry.steps] as const
					),
					[["default"], step.default]
				]);

				return {
					step: value
						? {
								type: "Switch",
								value,
								cases: step.cases.map((entry, index) => ({
									values: entry.values,
									steps: branches[index]?.steps ?? []
								})),
								default: branches.at(-1)?.steps ?? []
							}
						: null,
					stops: branches.every(branch => branch.stops)
				};
			}
		}
	}

	/**
	 * Compiles the branches of one step. Each starts from what was known before it. Afterwards, a
	 * variable any branch set may be empty, and an action any branch that carries on took counts
	 * as taken.
	 *
	 * @param position What's known before the step.
	 * @param branches Each branch's path within the step, and its steps.
	 * @returns Each branch compiled, in order.
	 */
	private _branches(
		position: Position,
		branches: readonly (readonly [readonly (string | number)[], readonly FlowStep[]])[]
	): CompiledList[] {
		const results = branches.map(([key, steps]) => {
			const scope = new Map(position.scope);
			const taken = new Set(position.taken);
			const result = this.compile(steps, {
				place: position.place,
				scope,
				taken,
				path: [...position.path, ...key],
				depth: position.depth + 1
			});

			return { ...result, scope, taken };
		});

		for (const result of results.filter(entry => !entry.stops)) {
			for (const type of result.taken) position.taken.add(type);

			for (const [name, definition] of result.scope)
				if (!position.scope.has(name))
					position.scope.set(
						name,
						definition.type === "collection"
							? definition
							: { ...definition, nullable: true }
					);
		}

		return results;
	}

	/**
	 * Compiles an expression.
	 *
	 * @param source The expression.
	 * @param scope The variables it may read.
	 * @param path Where it is.
	 * @returns The compiled expression, or null after reporting why it can't be.
	 */
	private _expression(
		source: string,
		scope: ReadonlyMap<string, ResponseVariableDefinition>,
		path: FlowPath
	): CompiledExpression | null {
		try {
			const expression = compileExpression(source, expressionScope(scope));

			for (const name of expression.variables) this.reads.add(name);

			return expression;
		} catch (error) {
			if (!(error instanceof ExpressionError)) throw error;

			this._report(path, error.message);
			return null;
		}
	}

	/**
	 * Checks that nothing was done to the member, or asked of a person, on a path that ends or
	 * moves the case.
	 *
	 * @param position What's known where the case ends or moves.
	 * @param doing What ends or moves it, for the message.
	 */
	private _leaves(position: Position, doing: string): void {
		if (position.taken.has("DeleteContent") || position.taken.has("Infraction"))
			this._report(
				position.path,
				`${doing} does nothing to the member, so nothing may delete or punish before it.`
			);

		if (position.taken.has("Escalate"))
			this._report(position.path, `${doing} can't follow escalating it.`);
	}

	/**
	 * Records a problem.
	 *
	 * @param path Where it is.
	 * @param message What's wrong.
	 */
	private _report(path: FlowPath, message: string): void {
		this.diagnostics.push({ path, message });
	}
}

/**
 * Lets expressions read the variables in scope.
 *
 * @param scope The variables.
 * @returns The scope expressions compile against.
 */
export function expressionScope(
	scope: ReadonlyMap<string, ResponseVariableDefinition>
): ExpressionScope {
	return {
		resolve: name => {
			const definition = scope.get(name);

			if (!definition) return undefined;
			if (definition.type === "collection") return { base: "list", nullable: false };

			return { base: definition.type, nullable: definition.nullable === true };
		}
	};
}

/**
 * Describes a variable a step set, for the steps after it.
 *
 * @param type The value's type.
 * @returns Its definition.
 */
function describeVariable(type: ExpressionType): ResponseVariableDefinition {
	const description = "A value set by an earlier step.";

	if (type.base === "list" || type.base === "collection")
		return {
			type: "collection",
			description,
			items: { value: { type: "string", description: "The item.", example: "item" } },
			example: [{ value: "item" }]
		};

	switch (type.base) {
		case "number":
			return { type: "number", description, example: 1, nullable: type.nullable };
		case "boolean":
			return { type: "boolean", description, example: true, nullable: type.nullable };
		default:
			return { type: "string", description, example: "value", nullable: type.nullable };
	}
}

/**
 * Names what an action does, for telling repeats apart: each custom signal may be asked once.
 *
 * @param step The action.
 * @returns Its key.
 */
function actionKey(step: FlowActionStep): string {
	return step.type === "AskJev" ? `AskJev:${step.signal}` : step.type;
}
