import {
	renderCompiledResponse,
	type CompiledResponse,
	type ResponseVariableDefinitions
} from "@repaint/responses";
import { parseDuration } from "@repaint/utils";

import {
	analyzeCustomCommand,
	createArgumentVariables,
	createStepOutputVariables,
	CustomCommandBaseVariableDefinitions,
	type CompiledCustomCommandStep
} from "./Analysis.js";
import { evaluateExpression, isTruthy, type CompiledExpression } from "./Expressions.js";
import type { CustomCommand, CustomCommandStep, PromptStep } from "./Schema.js";

/**
 * One thing that happened in a test run.
 */
export interface SimulationEntry {
	/** The step's path, such as `steps.2.then.0`. */
	readonly path: string;

	/** How deeply the step is nested. */
	readonly depth: number;

	/** The step type. */
	readonly type: string;

	/** What happened, in plain words. */
	readonly detail: string;

	/** The text of a message the step sent, when it sent one. */
	readonly message?: string;

	/** A prompt's button labels, so the test can press a different one. */
	readonly choices?: readonly string[];

	/** How many of the prompt's buttons share a row. */
	readonly columns?: number;

	/** Which of the prompt's buttons were greyed out. */
	readonly disabled?: readonly boolean[];

	/** The position of the button the test pressed. */
	readonly chosen?: number;

	/** The key that picks this prompt's button in a later test: its path and how many times it showed. */
	readonly pressKey?: string;
}

/**
 * The result of a test run.
 */
export interface SimulationResult {
	/** How the run ended. */
	readonly outcome: "Completed" | "Stopped" | "Failed" | "Paused" | "Errored";

	/** Why it ended early, when it did. */
	readonly reason: string | null;

	/** What happened, in order. */
	readonly entries: readonly SimulationEntry[];
}

/**
 * What a test run starts from.
 */
export interface SimulationInput {
	/** The values typed for the arguments, by name. */
	readonly args: Readonly<Record<string, string>>;

	/** The server's tables. */
	readonly tables: readonly SimulationTable[];

	/**
	 * The button the test presses each time a prompt shows, by the prompt's path and how many
	 * times it showed, such as `steps.3#2`. The first by default.
	 */
	readonly presses?: Readonly<Record<string, number>>;
}

/**
 * A table the test run can look entries up in.
 */
interface SimulationTable {
	readonly name: string;
	readonly entries: readonly { readonly key: string; readonly value: string }[];
}

/**
 * The most steps a test run executes.
 */
const MaximumSimulatedSteps = 250;

/**
 * Runs a command against example data, without touching Discord: expressions are evaluated,
 * messages rendered, and actions described instead of performed.
 *
 * @param command The command.
 * @param input The typed arguments, the server's tables, and the buttons to press.
 * @returns What happened.
 */
export function simulateCustomCommand(
	command: CustomCommand,
	input: SimulationInput
): SimulationResult {
	const analysis = analyzeCustomCommand(command);
	if (!analysis.steps)
		return {
			outcome: "Errored",
			reason: "Fix the command's problems before testing it.",
			entries: []
		};

	const simulation = new Simulation(command, input);
	return simulation.run(analysis.steps);
}

/**
 * Ends a test run early.
 */
class SimulationEnd extends Error {
	public constructor(
		public readonly outcome: SimulationResult["outcome"],
		message: string
	) {
		super(message);
	}
}

/**
 * The state of one test run.
 */
class Simulation {
	/**
	 * What happened so far.
	 */
	private readonly _entries: SimulationEntry[] = [];

	/**
	 * Every variable value, by name.
	 */
	private readonly _values: Record<string, unknown>;

	/**
	 * The command.
	 */
	private readonly _command: CustomCommand;

	/**
	 * The server's tables.
	 */
	private readonly _tables: readonly SimulationTable[];

	/**
	 * The button pressed each time a prompt shows, by press key.
	 */
	private readonly _presses: Readonly<Record<string, number>>;

	/**
	 * How many times each prompt showed so far, by path.
	 */
	private readonly _occurrences: Record<string, number> = {};

	/**
	 * The number of steps run so far.
	 */
	private _steps = 0;

	/**
	 * Prepares a test run with example values and the typed arguments.
	 */
	public constructor(command: CustomCommand, input: SimulationInput) {
		this._command = command;
		this._tables = input.tables;
		this._presses = input.presses ?? {};
		this._values = {
			...examples(CustomCommandBaseVariableDefinitions),
			command_name: command.name
		};

		for (const argument of command.arguments) {
			const name = `args.${argument.name}`;
			const typed = input.args[argument.name]?.trim() ?? "";
			Object.assign(this._values, examples(createArgumentVariables(argument)));

			if (!typed) {
				this._values[name] =
					argument.default ??
					(argument.type === "boolean"
						? false
						: argument.required
							? this._values[name]
							: null);
				continue;
			}

			this._values[name] = parseTyped(argument.type, typed);
			if (argument.type === "duration") this._values[`${name}.ms`] = parseDuration(typed);
		}
	}

	/**
	 * Runs the steps and reports what happened.
	 */
	public run(steps: readonly CompiledCustomCommandStep[]): SimulationResult {
		try {
			const flow = this._execute(steps, "steps", 0);
			return {
				outcome: flow === "stop" ? "Stopped" : "Completed",
				reason: null,
				entries: this._entries
			};
		} catch (error) {
			if (!(error instanceof SimulationEnd)) throw error;
			return { outcome: error.outcome, reason: error.message, entries: this._entries };
		}
	}

	/**
	 * Runs a list of steps.
	 */
	private _execute(
		steps: readonly CompiledCustomCommandStep[],
		path: string,
		depth: number
	): "continue" | "stop" {
		for (const [index, step] of steps.entries()) {
			if (++this._steps > MaximumSimulatedSteps)
				throw new SimulationEnd(
					"Errored",
					`The command ran more than ${MaximumSimulatedSteps} steps.`
				);

			if (this._executeStep(step, `${path}.${index}`, depth) === "stop") return "stop";
		}

		return "continue";
	}

	/**
	 * Runs one step.
	 */
	private _executeStep(
		step: CompiledCustomCommandStep,
		path: string,
		depth: number
	): "continue" | "stop" {
		const source = step.source as CustomCommandStep & Record<string, unknown>;
		const log = (detail: string, message?: string, extra?: Partial<SimulationEntry>) =>
			this._entries.push({ path, depth, type: step.type, detail, message, ...extra });
		const id = (expression: CompiledExpression | undefined) =>
			expression ? String(this._evaluate(expression) ?? "nobody") : "nobody";

		this._setExamples(source);

		switch (step.type) {
			case "Reply":
				log("Replies to the member.", this._render(step.response));
				return "continue";

			case "SendMessage":
				log(
					`Sends a message to channel ${id(step.channel)}.`,
					this._render(step.response)
				);
				return "continue";

			case "Fail":
				log("Replies with an error and stops.", this._render(step.response));
				throw new SimulationEnd("Failed", "A Fail step ended the command.");

			case "Stop":
				log("Stops the command.");
				return "stop";

			case "SetVariable": {
				const value = this._evaluate(step.value);
				this._values[`vars.${step.source.name}`] = value;
				log(`Sets vars.${step.source.name} to ${JSON.stringify(value)}.`);
				return "continue";
			}

			case "If": {
				const isTrue = isTruthy(this._evaluate(step.condition));
				log(
					`The condition is ${isTrue ? "true, so Then runs" : "false, so Otherwise runs"}.`
				);
				return isTrue
					? this._execute(step.then, `${path}.then`, depth + 1)
					: this._execute(step.else, `${path}.else`, depth + 1);
			}

			case "Switch": {
				const value = this._evaluate(step.value);
				const index = step.cases.findIndex(entry =>
					entry.values.includes(value as never)
				);
				log(
					index === -1
						? `${JSON.stringify(value)} matches no case, so Otherwise runs.`
						: `${JSON.stringify(value)} matches case ${index + 1}.`
				);
				return index === -1
					? this._execute(step.default, `${path}.default`, depth + 1)
					: this._execute(
							step.cases[index]!.steps,
							`${path}.cases.${index}.steps`,
							depth + 1
						);
			}

			case "GetMember":
				log(`Looks up member ${id(step.user)}; the test uses example details.`);
				return "continue";

			case "GetInfractions":
				log(
					`Reads infractions of ${id(step.user)}; the test uses one example infraction.`
				);
				return "continue";

			case "Punish":
				log(
					`Would ${step.source.action.toLowerCase()} ${id(step.user)}${this._text(step.reason) ? ` for "${this._text(step.reason)}"` : ""}.`
				);
				return "continue";

			case "AddRoles":
			case "RemoveRoles":
				log(
					`Would ${step.type === "AddRoles" ? "give" : "remove"} ${step.source.roles.length} role(s) ${step.type === "AddRoles" ? "to" : "from"} ${id(step.user)}.`
				);
				return "continue";

			default:
				return this._executeGeneric(step, path, depth, log, id);
		}
	}

	/**
	 * Runs one of the steps compiled into the shared shape.
	 */
	private _executeGeneric(
		step: Extract<CompiledCustomCommandStep, { branches: unknown }>,
		path: string,
		depth: number,
		log: (detail: string, message?: string, extra?: Partial<SimulationEntry>) => void,
		id: (expression: CompiledExpression | undefined) => string
	): "continue" | "stop" {
		const source = step.source as CustomCommandStep & Record<string, unknown>;
		const text = (field: string) => (step.texts[field] ? this._text(step.texts[field]) : "");

		switch (step.type) {
			case "DirectMessage":
				log(
					`Would message ${id(step.expressions.user)} directly.`,
					this._render(step.response!)
				);
				return "continue";
			case "EditMessage":
				log(
					`Would edit message ${id(step.expressions.message)}.`,
					this._render(step.response!)
				);
				return "continue";
			case "ManageMessage":
				log(
					`Would ${String(source.action).toLowerCase()} message ${id(step.expressions.message)}.`
				);
				return "continue";
			case "UpdateInfraction":
				log(`Would update infraction ${id(step.expressions.infraction)}.`);
				return "continue";
			case "DeleteInfraction":
				log(`Would delete infraction ${id(step.expressions.infraction)}.`);
				return "continue";
			case "SetNickname":
				log(
					text("nickname")
						? `Would rename ${id(step.expressions.user)} to "${text("nickname")}".`
						: `Would reset the nickname of ${id(step.expressions.user)}.`
				);
				return "continue";
			case "Timeout":
				log(
					text("duration")
						? `Would time out ${id(step.expressions.user)} for ${text("duration")}.`
						: `Would end the timeout of ${id(step.expressions.user)}.`
				);
				return "continue";
			case "Wait":
				log(`Waits ${Number(source.delay_ms) / 1_000} seconds.`);
				return "continue";
			case "Lookup": {
				const table = this._tables.find(entry => entry.name === source.table);
				const entries = table?.entries ?? [];

				if (source.random) {
					const entry = entries[Math.floor(Math.random() * entries.length)];
					this._setOutputs(source.id, {
						found: entry !== undefined,
						key: entry?.key ?? null,
						value: entry?.value ?? null
					});
					log(
						entry
							? `Picks "${entry.key}" at random from the ${String(source.table)} table.`
							: `The ${String(source.table)} table has no entries to pick from.`
					);
					return "continue";
				}

				const key = text("key");
				const entry = entries.find(
					candidate => candidate.key.toLowerCase() === key.toLowerCase()
				);
				this._setOutputs(source.id, {
					found: entry !== undefined,
					key: entry?.key ?? null,
					value: entry?.value ?? null
				});
				log(
					entry
						? `Finds "${key}" in the ${String(source.table)} table.`
						: `"${key}" isn't in the ${String(source.table)} table.`
				);
				return "continue";
			}
			case "Remember": {
				const value = JSON.stringify(this._evaluate(step.expressions.value!));
				log(
					source.operation === "add"
						? `Would add ${value} to "${text("key")}".`
						: `Would store ${value} as "${text("key")}".`
				);
				return "continue";
			}
			case "Leaderboard":
				log(`Ranks members by "${text("key")}". A test uses an example ranking.`);
				return "continue";
			case "Repeat": {
				let turns = 0;
				for (; turns < Number(source.limit); turns++) {
					if (!isTruthy(this._evaluate(step.expressions.condition!))) break;
					if (
						this._execute(step.branches[0]!, `${path}.steps`, depth + 1) ===
						"stop"
					)
						return "stop";
				}
				log(`Repeated ${turns} time(s).`);
				return "continue";
			}
			case "Recall":
				this._setOutputs(source.id, { found: false, value: null });
				log(`Reads "${text("key")}"; nothing is stored during a test.`);
				return "continue";
			case "Forget":
				log(`Would remove the stored "${text("key")}".`);
				return "continue";
			case "Prompt": {
				const prompt = source as unknown as PromptStep;
				const expired = step.branches.at(-1)!;
				const isMany = prompt.presses === "many";
				const isMenu = prompt.input === "menu";
				const labels = prompt.choices.map(
					(entry, position) => text(`choices.${position}.label`) || entry.label
				);
				const disabled = prompt.choices.map((_, position) => {
					const condition = step.expressions[`choices.${position}.disabled`];
					return condition && !isMenu ? isTruthy(this._evaluate(condition)) : false;
				});

				// Each time a prompt shows, such as each turn of a loop, the test can press a
				// different button. A greyed-out button can't be pressed.
				const occurrence = (this._occurrences[path] =
					(this._occurrences[path] ?? 0) + 1);
				const pressKey = `${path}#${occurrence}`;
				const wanted = Math.min(
					this._presses[pressKey] ?? 0,
					prompt.choices.length - 1
				);
				const index = disabled[wanted] ? disabled.indexOf(false) : wanted;
				if (index === -1)
					throw new SimulationEnd(
						"Paused",
						"Every button of a prompt is greyed out."
					);
				const choice = prompt.choices[index]!;

				const shows = isMenu
					? `a menu of ${prompt.choices.length} option(s)`
					: `${prompt.choices.length} button(s)`;
				const action = isMenu ? "chooses" : "presses";
				log(
					isMany
						? `Shows ${shows} until it expires. The test ${action} "${labels[index]}" once.`
						: `Shows ${shows} and waits. The test ${action} "${labels[index]}".`,
					this._render(step.response!),
					{
						choices: labels,
						disabled,
						chosen: index,
						pressKey,
						columns: isMenu ? 1 : prompt.columns
					}
				);
				if (prompt.id !== null)
					Object.assign(
						this._values,
						examples(
							createStepOutputVariables(
								prompt as CustomCommandStep & { id: string }
							)
						)
					);
				this._setOutputs(prompt.id, {
					session: "test",
					choice: choice.value,
					choices: [choice.value],
					"choice.label": choice.label
				});

				const flow = this._execute(
					step.branches[index]!,
					`${path}.choices.${index}.steps`,
					depth + 1
				);
				if (!isMany) return flow;

				// Presses run on their own; the command continues once the prompt expires.
				log("The prompt expires.");
				return this._execute(expired, `${path}.expired`, depth + 1);
			}
			case "Schedule":
				log(
					`Runs these steps after ${String(source.delay)}, while the command continues now.`
				);
				this._execute(step.branches[0]!, `${path}.steps`, depth + 1);
				return "continue";
			case "ForEach": {
				const items = this._values[String(source.list)];
				const list = Array.isArray(items) ? items.slice(0, Number(source.limit)) : [];
				log(`Repeats for ${list.length} item(s) of ${String(source.list)}.`);

				for (const item of list) {
					// A list of text holds plain text; other lists hold items with fields.
					const fields =
						typeof item === "object" && item !== null
							? Object.entries(item as Record<string, unknown>)
							: [["value", item] as const];
					for (const [name, value] of fields)
						this._values[`${String(source.as)}.${name}`] = value;
					if (
						this._execute(step.branches[0]!, `${path}.steps`, depth + 1) ===
						"stop"
					)
						return "stop";
				}
				return "continue";
			}
			default:
				return "continue";
		}
	}

	/**
	 * Fills a step's outputs with example values, which real data would replace.
	 */
	private _setExamples(step: CustomCommandStep): void {
		if (step.id === null || step.type === "Prompt") return;

		Object.assign(
			this._values,
			examples(createStepOutputVariables(step as CustomCommandStep & { id: string }))
		);
	}

	/**
	 * Stores a step's outputs under `steps.<id>.`.
	 */
	private _setOutputs(id: string | null, outputs: Record<string, unknown>): void {
		if (id === null) return;

		for (const [name, value] of Object.entries(outputs))
			this._values[`steps.${id}.${name}`] = value;
	}

	/**
	 * Evaluates an expression, ending the test on errors such as dividing by zero.
	 */
	private _evaluate(expression: CompiledExpression): unknown {
		try {
			return evaluateExpression(expression, this._values);
		} catch (error) {
			throw new SimulationEnd("Errored", (error as Error).message);
		}
	}

	/**
	 * Renders a message to plain text for the report.
	 */
	private _render(response: CompiledResponse): string {
		const result = renderCompiledResponse(
			response,
			"0",
			`custom_commands.${this._command.name}`,
			this._fill(response)
		);
		if (result.status === "invalid")
			throw new SimulationEnd("Errored", result.diagnostic.message);
		if (result.status === "skipped") return "(Nothing; the message is empty.)";

		const { content, embeds } = result.body;
		const parts = [content ?? ""];
		for (const embed of embeds ?? [])
			parts.push(
				[
					embed.title,
					embed.description,
					...(embed.fields ?? []).map(field => `${field.name}: ${field.value}`)
				]
					.filter(Boolean)
					.join("\n")
			);

		return parts.filter(Boolean).join("\n\n") || "(A message without text.)";
	}

	/**
	 * Renders interpolated text, such as a reason.
	 */
	private _text(response: CompiledResponse): string {
		const result = renderCompiledResponse(
			response,
			"0",
			`custom_commands.${this._command.name}`,
			this._fill(response)
		);
		return result.status === "ready" ? (result.body.content ?? "").trim() : "";
	}

	/**
	 * Gives every variable a message reads a value.
	 */
	private _fill(response: CompiledResponse): Record<string, unknown> {
		return Object.fromEntries(
			response.variableNames.map((name, index) => [
				name,
				Object.hasOwn(this._values, name)
					? this._values[name]
					: response.variableDefinitions[index]!.type === "collection"
						? []
						: null
			])
		);
	}
}

/**
 * The example value of every variable.
 */
function examples(definitions: ResponseVariableDefinitions): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(definitions).map(([name, definition]) => [name, definition.example])
	);
}

/**
 * Converts typed text to an argument's value.
 */
function parseTyped(type: CustomCommand["arguments"][number]["type"], typed: string): unknown {
	if (type === "integer" || type === "number")
		return Number.isFinite(Number(typed)) ? Number(typed) : null;
	if (type === "boolean") return ["true", "yes", "y", "on"].includes(typed.toLowerCase());
	if (["user", "member", "channel", "role"].includes(type))
		return /\d{17,20}/.exec(typed)?.[0] ?? typed;

	return typed;
}
