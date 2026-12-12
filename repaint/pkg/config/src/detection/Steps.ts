import { z } from "zod";

import { MaximumExpressionLength } from "../custom-commands/Expressions.js";
import {
	AskJevStepSchema,
	DeleteContentStepSchema,
	DetectionActionConfigSchema,
	InfractionStepSchema,
	LogStepSchema,
	NotifyStepSchema
} from "./Actions.js";

/**
 * The most steps one flow can contain, counting nested ones, as one custom command.
 */
export const MAX_FLOW_STEPS = 100;

/**
 * The deepest steps may nest inside If and Switch, as in custom commands.
 */
export const MAX_FLOW_DEPTH = 8;

/**
 * The most cases one Switch step may have.
 */
export const MAX_SWITCH_CASES = 25;

/**
 * A name a Set variable step gives, read as `vars.<name>`.
 */
export const FlowVariableNameSchema = z
	.string()
	.trim()
	.regex(
		/^[a-z][a-z0-9_]{0,31}$/,
		"Start with a letter, then use up to 31 lowercase letters, numbers, and underscores."
	);

/**
 * An expression a step reads.
 */
const ExpressionSchema = z
	.string()
	.trim()
	.min(1, "Enter an expression.")
	.max(MaximumExpressionLength);

/**
 * One action, with the settings it's stored and run with.
 */
export type FlowActionStep = z.output<typeof DetectionActionConfigSchema>;

/**
 * Runs one of two branches.
 */
export interface FlowIfStep {
	/** The step's type. */
	readonly type: "If";

	/** What decides the branch. */
	readonly condition: string;

	/** The steps when it's true. */
	readonly then: readonly FlowStep[];

	/** The steps when it isn't. */
	readonly else: readonly FlowStep[];
}

/**
 * Runs the branch whose values match an expression.
 */
export interface FlowSwitchStep {
	/** The step's type. */
	readonly type: "Switch";

	/** What's matched. */
	readonly value: string;

	/** Each branch, with the values that pick it. */
	readonly cases: readonly {
		readonly values: readonly (string | number | boolean)[];
		readonly steps: readonly FlowStep[];
	}[];

	/** The steps when no case matches. */
	readonly default: readonly FlowStep[];
}

/**
 * Keeps an expression's value as `vars.<name>`.
 */
export interface FlowSetVariableStep {
	/** The step's type. */
	readonly type: "SetVariable";

	/** The variable's name, without `vars.`. */
	readonly name: string;

	/** Its value. */
	readonly value: string;
}

/**
 * Ends the run of the steps it's in, branches included.
 */
export interface FlowStopStep {
	/** The step's type. */
	readonly type: "Stop";
}

/**
 * A flow's ID, as a Route step names it.
 */
export const FlowIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "Choose a flow.");

/**
 * Closes the case, doing nothing to the member.
 */
export interface FlowCloseStep {
	/** The step's type. */
	readonly type: "Close";
}

/**
 * Keeps the case waiting for a moderator, marked and alerted afresh.
 */
export interface FlowEscalateStep {
	/** The step's type. */
	readonly type: "Escalate";
}

/**
 * Moves the signal, or the case, to another flow.
 */
export interface FlowRouteStep {
	/** The step's type. */
	readonly type: "Route";

	/** The flow it moves to. */
	readonly flow: string;
}

/**
 * Keeps the signal that arrived from counting in this flow. Only arrival steps can ignore.
 */
export interface FlowIgnoreStep {
	/** The step's type. */
	readonly type: "Ignore";
}

/**
 * One step of a flow. There are no waits, prompts, or loops, so running steps never takes more
 * work than there are steps, and nothing is ever left paused.
 */
export type FlowStep =
	| FlowIfStep
	| FlowSwitchStep
	| FlowSetVariableStep
	| FlowStopStep
	| FlowIgnoreStep
	| FlowCloseStep
	| FlowEscalateStep
	| FlowRouteStep
	| FlowActionStep;

/**
 * A step's type.
 */
export type FlowStepType = FlowStep["type"];

/**
 * A nested list of steps.
 */
export const FlowStepListSchema: z.ZodType<FlowStep[]> = z.lazy(() =>
	z.array(FlowStepSchema).max(MAX_FLOW_STEPS)
);

/**
 * One step of a flow, sharing its shape and expression language with custom commands' steps.
 */
export const FlowStepSchema: z.ZodType<FlowStep> = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("If"),
		condition: ExpressionSchema,
		// oxlint-disable-next-line unicorn/no-thenable -- A branch is a list of steps.
		then: FlowStepListSchema.default([]),
		else: FlowStepListSchema.default([])
	}),
	z.object({
		type: z.literal("Switch"),
		value: ExpressionSchema,
		cases: z
			.array(
				z.object({
					values: z
						.array(z.union([z.string().max(200), z.number(), z.boolean()]))
						.min(1, "Add at least one value.")
						.max(25),
					steps: FlowStepListSchema.default([])
				})
			)
			.min(1, "Add at least one case.")
			.max(MAX_SWITCH_CASES),
		default: FlowStepListSchema.default([])
	}),
	z.object({
		type: z.literal("SetVariable"),
		name: FlowVariableNameSchema,
		value: ExpressionSchema
	}),
	z.object({ type: z.literal("Stop") }),
	z.object({ type: z.literal("Ignore") }),
	z.object({ type: z.literal("Close") }),
	z.object({ type: z.literal("Escalate") }),
	z.object({ type: z.literal("Route"), flow: FlowIdSchema }),
	DeleteContentStepSchema,
	InfractionStepSchema,
	NotifyStepSchema,
	LogStepSchema,
	AskJevStepSchema
]);

/**
 * Lists a step's nested step lists with their paths relative to the step.
 *
 * @param step The step.
 * @returns Each list and its path, such as `["cases", 0, "steps"]`.
 */
export function nestedFlowSteps(
	step: FlowStep
): readonly (readonly [readonly (string | number)[], readonly FlowStep[]])[] {
	switch (step.type) {
		case "If":
			return [
				[["then"], step.then],
				[["else"], step.else]
			];
		case "Switch":
			return [
				...step.cases.map(
					(entry, index) => [["cases", index, "steps"], entry.steps] as const
				),
				[["default"], step.default]
			];
		default:
			return [];
	}
}

/**
 * Lists every action a list of steps could take, in any branch.
 *
 * @param steps The steps.
 * @returns The actions, in the order they're written.
 */
export function flowActions(steps: readonly FlowStep[]): FlowActionStep[] {
	return steps.flatMap(step =>
		isFlowAction(step)
			? [step]
			: nestedFlowSteps(step).flatMap(([, nested]) => flowActions(nested))
	);
}

/**
 * Checks whether a step is an action.
 *
 * @param step The step.
 * @returns Whether it is.
 */
export function isFlowAction(step: FlowStep): step is FlowActionStep {
	return (
		step.type === "DeleteContent" ||
		step.type === "Infraction" ||
		step.type === "Notify" ||
		step.type === "Log" ||
		step.type === "AskJev"
	);
}
