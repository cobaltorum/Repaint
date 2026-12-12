import {
	evaluateExpression,
	isTruthy,
	type CompiledExpression
} from "../custom-commands/Expressions.js";
import type { CompiledFlowStep } from "./FlowAnalysis.js";
import type { FlowActionStep } from "./Steps.js";

/**
 * What running a list of steps decided.
 */
export interface FlowOutcome {
	/** The actions taken, in the order reached. */
	readonly actions: readonly FlowActionStep[];

	/** The variables a condition needed and couldn't have, if any. */
	readonly unread: readonly string[];

	/** Whether the signal that arrived is to be ignored. */
	readonly isIgnored: boolean;

	/** Whether the case is to be closed, doing nothing to the member. */
	readonly isClosed: boolean;

	/** Whether the case is to wait for a moderator, marked. */
	readonly isEscalated: boolean;

	/** The flow the signal or case is to move to, or null. */
	readonly route: string | null;
}

/**
 * Runs a flow's compiled steps over values already gathered. It's pure: nothing is fetched or
 * changed, so the bot, a test run, and tests get the same answer.
 *
 * @remarks A value missing from `values` is unknown, which isn't the same as false: an If or
 * Switch that needs one takes neither branch, and the variable is named in `unread`.
 * @param steps The compiled steps.
 * @param values What the steps can read, by variable name.
 * @returns What they decided.
 */
export function runFlowSteps(
	steps: readonly CompiledFlowStep[],
	values: Readonly<Record<string, unknown>>
): FlowOutcome {
	const run = new FlowStepRun(values);

	run.run(steps);

	return {
		actions: run.actions,
		unread: [...run.unread],
		isIgnored: run.isIgnored,
		isClosed: run.isClosed,
		isEscalated: run.isEscalated,
		route: run.route
	};
}

/**
 * One run of a flow's steps.
 */
class FlowStepRun {
	/**
	 * The actions taken, in the order reached.
	 */
	public readonly actions: FlowActionStep[] = [];

	/**
	 * The variables a condition needed and couldn't have.
	 */
	public readonly unread = new Set<string>();

	/**
	 * Whether an Ignore step was reached.
	 */
	public isIgnored = false;

	/**
	 * Whether a Close step was reached.
	 */
	public isClosed = false;

	/**
	 * Whether an Escalate step was reached.
	 */
	public isEscalated = false;

	/**
	 * The flow a Route step named, or null.
	 */
	public route: string | null = null;

	/**
	 * What's known, by variable name.
	 */
	private readonly _known: Record<string, unknown>;

	/**
	 * The variables whose values depend on something that couldn't be read.
	 */
	private readonly _unset = new Set<string>();

	/**
	 * @param values What the steps can read, by variable name.
	 */
	public constructor(values: Readonly<Record<string, unknown>>) {
		this._known = { ...values };
	}

	/**
	 * Runs a list of steps.
	 *
	 * @param list The steps.
	 * @returns Whether a Stop ended the run.
	 */
	public run(list: readonly CompiledFlowStep[]): boolean {
		return list.some(step => this._step(step));
	}

	/**
	 * Runs one step.
	 *
	 * @param step The step.
	 * @returns Whether a Stop ended the run.
	 */
	private _step(step: CompiledFlowStep): boolean {
		switch (step.type) {
			case "Stop":
				return true;
			case "Ignore":
				this.isIgnored = true;
				return true;
			case "Close":
				this.isClosed = true;
				return true;
			case "Escalate":
				this.isEscalated = true;
				return false;
			case "Route":
				this.route = step.flow;
				return true;
			case "Action":
				this.actions.push(step.action);
				return false;
			case "SetVariable": {
				const result = this._read(step.value);

				if (result) {
					this._unset.delete(step.name);
					this._known[step.name] = result.value;
				} else {
					this._forget(step.name);
				}

				return false;
			}
			case "If": {
				const result = this._read(step.condition);

				if (result) return this.run(isTruthy(result.value) ? step.then : step.else);

				this._forgetWithin([step.then, step.else]);
				return false;
			}
			case "Switch": {
				const result = this._read(step.value);

				if (!result) {
					this._forgetWithin([
						...step.cases.map(entry => entry.steps),
						step.default
					]);
					return false;
				}

				const matched = step.cases.find(entry =>
					entry.values.some(value => value === result.value)
				);

				return this.run(matched ? matched.steps : step.default);
			}
		}
	}

	/**
	 * Evaluates an expression.
	 *
	 * @param expression The expression.
	 * @returns Its value, or undefined where it can't be worked out.
	 */
	private _read(expression: CompiledExpression): { value: unknown } | undefined {
		const missing = expression.variables.filter(name => {
			if (Object.hasOwn(this._known, name)) return false;

			// One only a branch that wasn't taken sets is empty, not unknown.
			if (name.startsWith("vars.") && !this._unset.has(name)) {
				this._known[name] = null;
				return false;
			}

			return true;
		});

		if (missing.length) {
			for (const name of missing) this.unread.add(name);
			return undefined;
		}

		try {
			return { value: evaluateExpression(expression, this._known) };
		} catch {
			// Such as a division by zero.
			for (const name of expression.variables) this.unread.add(name);
			return undefined;
		}
	}

	/**
	 * Marks a variable as unknown.
	 *
	 * @param name The variable.
	 */
	private _forget(name: string): void {
		this._unset.add(name);
		delete this._known[name];
	}

	/**
	 * Marks what branches that couldn't be chosen would have set as unknown.
	 *
	 * @param branches The branches.
	 */
	private _forgetWithin(branches: readonly (readonly CompiledFlowStep[])[]): void {
		for (const step of branches.flat()) {
			if (step.type === "SetVariable") this._forget(step.name);
			if (step.type === "If") this._forgetWithin([step.then, step.else]);
			if (step.type === "Switch")
				this._forgetWithin([...step.cases.map(entry => entry.steps), step.default]);
		}
	}
}
