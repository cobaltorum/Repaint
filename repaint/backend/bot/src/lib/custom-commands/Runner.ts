import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ButtonStyle, ComponentType, Snowflake } from "@discordjs/core";
import {
	CompiledCustomCommandStep,
	CustomCommand as CustomCommandConfig,
	evaluateExpression,
	isTruthy,
	CompiledExpression,
	CustomCommandStep,
	GenericStepType,
	PromptStep
} from "@repaint/config";
import {
	AuditActorType,
	CustomCommandRunStatus,
	CustomCommandSessionKind,
	Infraction,
	parseRecordId
} from "@repaint/database";
import {
	createCommonResponseVariables,
	createInfractionVariables,
	createMemberVariablesWithPrefix,
	ResponseBody,
	ResponseRenderResult,
	CompiledResponse
} from "@repaint/responses";
import {
	PermanentExpirationRegex,
	parseDuration,
	MaximumMuteDuration,
	timeoutUntil
} from "@repaint/utils";
import { sql } from "kysely";
import { GuildChannel, Member } from "@repaint/discord-core";
import { BotOperationError } from "@lib/BotErrors.js";
import { applyRoleAction } from "@lib/Actions.js";
import {
	createInfractionListEntry,
	resolveInfractionListExecutors
} from "@lib/infractions/Management.js";
import {
	undoInfractionPunishment,
	updateInfractionExpiration,
	ban,
	kick,
	mute,
	unban,
	unmute,
	warn
} from "@lib/infractions/Punishments.js";
import { AuditActor, AuditLog, deletedInfractionEvent } from "@lib/AuditLog.js";
import { isDiscordNotFoundError, getKnownChannelName, captureError } from "@lib/Utils.js";
import { client, database } from "@root/Runtime.js";
import { CommandReplier } from "./Replies.js";
import { recordRun } from "./Runs.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { InfractionManager } from "@lib/infractions/Infractions.js";
import { MessageDeletions } from "@lib/MessageDeletions.js";

/**
 * The most steps one run may execute, counting repeats inside branches and loops.
 */
const MaximumStepsRun = 250;

/**
 * The most actions one run may perform: punishments, role and member changes, and messages.
 */
const MaximumActions = 10;

/**
 * The most messages one run may send, including replies.
 */
const MaximumMessages = 5;

/**
 * The longest one run may take, in milliseconds, not counting Wait steps.
 */
const MaximumRunTime = 15_000;

/**
 * The most values one server may store.
 */
const MaximumStoredValues = 5_000;

/**
 * The button colors of prompt choices.
 */
const ChoiceStyles = {
	Primary: ButtonStyle.Primary,
	Secondary: ButtonStyle.Secondary,
	Success: ButtonStyle.Success,
	Danger: ButtonStyle.Danger
} as const;

/**
 * Matches stored values that are numbers, in the database's regular expression syntax.
 */
const NumericPattern = "^-?[0-9]+(\\.[0-9]+)?$";

/**
 * Where a run starts: at the beginning, after a prompt's button, or with scheduled steps.
 */
export type RunEntry =
	| { readonly kind: "start" }
	| {
			readonly kind: "resume";

			/** The path of the prompt step whose button was pressed. */
			readonly promptPath: string;

			/** The pressed button's position. */
			readonly choice: number;

			/** Every chosen option, in order, for a menu that allows several; each one's steps run. */
			readonly choices?: readonly number[];

			/** The path of the list the paused run began in, where continuing stops. */
			readonly root: string;
	  }
	| {
			readonly kind: "scheduled";

			/** The path of the Schedule step whose steps run now. */
			readonly schedulePath: string;
	  }
	| {
			readonly kind: "press";

			/** The path of a prompt pressed many times, whose pressed button's branch runs alone. */
			readonly promptPath: string;

			/** The pressed button's position. */
			readonly choice: number;

			/** Every chosen option, in order, for a menu that allows several; each one's steps run. */
			readonly choices?: readonly number[];
	  }
	| {
			readonly kind: "expire";

			/** The path of the prompt that expired. */
			readonly promptPath: string;

			/** The path of the list the paused run began in, where continuing stops. */
			readonly root: string;

			/** Whether the command continues after the prompt, as prompts pressed many times do. */
			readonly continues: boolean;
	  };

/**
 * Everything one run needs.
 */
export interface RunInput {
	/** The command's configuration. */
	readonly command: CustomCommandConfig;

	/** A hash of the command's definition, saved with paused and scheduled runs. */
	readonly definitionHash: string;

	/** The compiled steps. */
	readonly steps: readonly CompiledCustomCommandStep[];

	/** The server's configuration. */
	readonly config: GuildConfig;

	/** The member running the command. */
	readonly executor: Member;

	/** The channel it runs in. */
	readonly channel: GuildChannel;

	/** The variables the run starts with: the arguments, or a saved run's values. */
	readonly values: Readonly<Record<string, unknown>>;

	/** Where the run starts. */
	readonly entry: RunEntry;

	/** Where the loops around a paused prompt were, by loop path, when resuming. */
	readonly loops?: Readonly<Record<string, number>>;

	/** Sends replies. */
	readonly replier: CommandReplier;

	/**
	 * Renders a message Repaint sends on the command's behalf, using its replacement if it has one.
	 */
	readonly renderMessage: (
		kind: "failed" | "done",
		variables: Record<string, unknown>
	) => ResponseRenderResult;
}

/**
 * What Repaint keeps about a sent prompt, to restore and clean up its message.
 */
export interface SavedPrompt {
	/** The components the prompt's own message had, without Repaint's buttons. */
	readonly components: readonly unknown[];

	/** The interaction that can edit the message, while its token lasts. */
	readonly webhook: { readonly applicationId: Snowflake; readonly token: string } | null;

	/** When the prompt was sent, in milliseconds since the epoch. */
	readonly sentAt: number;

	/** The buttons as they were sent. */
	readonly buttons?: readonly SavedButton[];

	/** How many buttons share a row. */
	readonly columns?: number;

	/** The menu's settings, when the prompt is a menu instead of buttons. */
	readonly menu?: SavedMenu;

	/** Whether the prompt is the pressed interaction's own message, edited as `@original`. */
	readonly isOriginal?: boolean;
}

/**
 * One prompt button as it was sent.
 */
export interface SavedButton {
	readonly label: string;
	readonly style: keyof typeof ChoiceStyles;
	readonly disabled: boolean;

	/** The smaller text under a menu option. */
	readonly description?: string;
}

/**
 * A menu prompt's settings as it was sent.
 */
export interface SavedMenu {
	readonly placeholder: string;
	readonly min: number;
	readonly max: number;
}

/**
 * Builds a prompt's menu row.
 *
 * @param options The options, as buttons are saved.
 * @param menu The menu's settings.
 * @param customId The menu's custom ID.
 * @param chosen The chosen options, once the prompt is done: the menu is disabled and shows them.
 * @returns The action row.
 */
export function createPromptMenu(
	options: readonly SavedButton[],
	menu: SavedMenu,
	customId: string,
	chosen?: readonly number[]
): unknown {
	return {
		type: ComponentType.ActionRow,
		components: [
			{
				type: ComponentType.StringSelect,
				custom_id: customId,
				placeholder: menu.placeholder || undefined,
				min_values: chosen ? undefined : menu.min,
				max_values: chosen ? undefined : menu.max,
				disabled: chosen !== undefined,
				options: options.map((option, index) => ({
					label: option.label,
					value: String(index),
					description: option.description || undefined,
					default: chosen?.includes(index) || undefined
				}))
			}
		]
	};
}

/**
 * Lays a prompt's buttons out in rows.
 *
 * @param buttons The buttons.
 * @param columns How many share a row.
 * @param customId The custom ID of each button, by position.
 * @param chosen The pressed button, once the prompt is done: every button is disabled, and only
 *   the pressed one keeps its color.
 * @returns The action rows.
 */
export function createPromptRows(
	buttons: readonly SavedButton[],
	columns: number,
	customId: (index: number) => string,
	chosen?: number
): unknown[] {
	const isDone = chosen !== undefined;
	const components = buttons.map((button, index) => ({
		type: ComponentType.Button,
		style: !isDone || index === chosen ? ChoiceStyles[button.style] : ButtonStyle.Secondary,
		label: button.label,
		custom_id: customId(index),
		disabled: isDone || button.disabled
	}));

	const rows: unknown[] = [];
	for (let index = 0; index < components.length; index += columns)
		rows.push({
			type: ComponentType.ActionRow,
			components: components.slice(index, index + columns)
		});

	return rows;
}

/**
 * What a saved session stores besides its row's columns.
 */
export interface SavedSession {
	/** Every variable at the time it paused. */
	readonly variables: Record<string, unknown>;

	/** The path of the list the run began in. */
	readonly root: string;

	/** The prompt the run paused at, for prompt sessions. */
	readonly prompt: SavedPrompt | null;

	/** Where each loop around the paused step was, by loop path. */
	readonly loops: Record<string, number>;
}

/**
 * Reads a session's saved values, which the database returns as text or as JSON.
 *
 * @param values The stored values.
 * @returns The parsed session.
 */
export function readSavedSession(values: unknown): SavedSession {
	const parsed = (
		typeof values === "string" ? JSON.parse(values) : values
	) as Partial<SavedSession>;
	return {
		variables: parsed.variables ?? {},
		root: parsed.root ?? "steps",
		prompt: parsed.prompt ?? null,
		loops: parsed.loops ?? {}
	};
}

/**
 * Removes or disables a prompt's buttons, keeping the message's own components. Private
 * prompts can only be edited while the interaction's 15-minute token lasts.
 *
 * @param data Where the message is, what Repaint saved about it, and the button row to show.
 * @returns Whether the message was edited.
 */
export async function restorePromptMessage(data: {
	channelId: Snowflake;
	messageId: Snowflake;
	prompt: SavedPrompt | null;
	buttons: readonly unknown[] | null;
}): Promise<boolean> {
	const components = [...(data.prompt?.components ?? []), ...(data.buttons ?? [])] as never;
	const webhook = data.prompt?.webhook;
	const isTokenValid = webhook && Date.now() - data.prompt!.sentAt < InteractionTokenLifetime;

	try {
		if (isTokenValid)
			await client.editInteractionReply(
				webhook.applicationId,
				webhook.token,
				{ components },
				data.prompt!.isOriginal ? "@original" : data.messageId
			);
		else await client.editChannelMessage(data.channelId, data.messageId, { components });
		return true;
	} catch {
		return false;
	}
}

/**
 * How long an interaction's token can edit its replies, with a margin, in milliseconds.
 */
const InteractionTokenLifetime = 14.5 * 60 * 1_000;

/**
 * Ends a run early with an outcome to record.
 */
class RunEnd extends Error {
	/**
	 * How the run ended.
	 */
	public readonly status: CustomCommandRunStatus;

	/**
	 * Creates a run ending.
	 *
	 * @param status How the run ended.
	 * @param message Why, in plain words.
	 */
	public constructor(status: CustomCommandRunStatus, message: string) {
		super(message);
		this.status = status;
	}
}

/**
 * Whether a list of steps let the run continue or stopped it.
 */
type Flow = "continue" | "stop";

/**
 * Runs a custom command and records the outcome.
 *
 * @param input The command, the member, the starting values, and where to reply.
 */
export async function runCustomCommand(input: RunInput): Promise<void> {
	const run = new CommandRun(input);
	const startedAt = performance.now();
	let status: CustomCommandRunStatus = CustomCommandRunStatus.Completed;
	let message: string | null = null;

	try {
		await run.start();
	} catch (error) {
		if (error instanceof RunEnd) {
			status = error.status;
			message = error.message;
		} else {
			status = CustomCommandRunStatus.Errored;
			message = "Something went wrong while running a step.";
			captureError(error, "A custom command failed unexpectedly.", {
				guildId: input.config.id,
				commandName: input.command.name,
				stepPath: run.currentPath
			});
		}

		if (status === CustomCommandRunStatus.Errored) await run.replyFailure(message);
	} finally {
		await input.replier
			.finish(() =>
				input.renderMessage("done", {
					command_name: input.command.name,
					...createMemberVariablesWithPrefix("executor_", input.executor)
				})
			)
			.catch(() => null);
	}

	recordRun({
		guildId: input.config.id,
		commandName: input.command.name,
		executorId: input.executor.id,
		executorName: input.executor.user.username,
		channelId: input.channel.id,
		status,
		message,
		stepPath: status === CustomCommandRunStatus.Completed ? null : run.currentPath,
		stepsRun: run.stepsRun,
		durationMs: performance.now() - startedAt - run.waitedMs
	});
}

/**
 * The state of one run.
 */
class CommandRun {
	/**
	 * The number of steps executed so far.
	 */
	public stepsRun = 0;

	/**
	 * The path of the step running now.
	 */
	public currentPath = "steps";

	/**
	 * The time spent in Wait steps, in milliseconds.
	 */
	public waitedMs = 0;

	/**
	 * The run's input.
	 */
	private readonly _input: RunInput;

	/**
	 * Every variable value, by name.
	 */
	private readonly _values: Record<string, unknown>;

	/**
	 * When the run must end, in milliseconds since the epoch; Wait steps extend it.
	 */
	private _deadline = Date.now() + MaximumRunTime;

	/**
	 * The current turn of each running loop, by loop path, saved with paused prompts.
	 */
	private readonly _loops: Record<string, number>;

	/**
	 * The number of actions performed so far.
	 */
	private _actions = 0;

	/**
	 * The number of messages sent so far.
	 */
	private _messages = 0;

	/**
	 * Prepares a run.
	 *
	 * @param input The run's input.
	 */
	public constructor(input: RunInput) {
		this._input = input;
		this._values = {
			// Expressions read server and bot details directly, not only through messages.
			...createCommonResponseVariables(
				input.config.id,
				client.state.guilds.get(input.config.id) ?? null,
				client.user,
				`custom_commands.${input.command.name}`
			),
			...createMemberVariablesWithPrefix("executor_", input.executor),
			command_name: input.command.name,
			channel_id: input.channel.id,
			channel_name: getKnownChannelName(input.channel) ?? input.channel.id,
			channel_mention: `<#${input.channel.id}>`,
			...input.values
		};
		this._loops = { ...input.loops };
	}

	/**
	 * Runs from the run's entry point.
	 */
	public async start(): Promise<void> {
		const { entry } = this._input;

		if (entry.kind === "start") {
			await this.execute(this._input.steps, "steps");
			return;
		}

		if (entry.kind === "scheduled") {
			const listPath = `${entry.schedulePath}.steps`;
			await this.execute(this._findList(listPath), listPath);
			return;
		}

		if (entry.kind === "expire") {
			const listPath = `${entry.promptPath}.expired`;
			if ((await this.execute(this._findList(listPath), listPath)) === "stop") return;
			if (entry.continues) await this._continueAfter(entry.promptPath, entry.root);
			return;
		}

		// A menu that allows several options runs each chosen option's steps in turn.
		for (const choice of entry.choices?.length ? entry.choices : [entry.choice]) {
			const branchPath = `${entry.promptPath}.choices.${choice}.steps`;
			if ((await this.execute(this._findList(branchPath), branchPath)) === "stop") return;
		}

		// A prompt pressed many times runs each press on its own; it continues when it expires.
		if (entry.kind === "resume") await this._continueAfter(entry.promptPath, entry.root);
	}

	/**
	 * Runs a list of steps in order.
	 *
	 * @param steps The steps.
	 * @param path The list's path.
	 * @param from The position of the first step to run.
	 * @returns Whether the run continues after the list.
	 */
	public async execute(
		steps: readonly CompiledCustomCommandStep[],
		path: string,
		from = 0
	): Promise<Flow> {
		for (let index = from; index < steps.length; index++) {
			this.currentPath = `${path}.${index}`;
			this._checkLimits();

			if ((await this._executeStep(steps[index]!, this.currentPath)) === "stop")
				return "stop";
		}

		return "continue";
	}

	/**
	 * Tells the member the command stopped unexpectedly.
	 *
	 * @param reason Why, in plain words.
	 */
	public async replyFailure(reason: string): Promise<void> {
		const response = this._input.renderMessage("failed", {
			command_name: this._input.command.name,
			failure_reason: reason,
			...createMemberVariablesWithPrefix("executor_", this._input.executor)
		});

		if (response.status === "ready")
			await this._input.replier
				.send(response.body, { ephemeral: true, type: "error" })
				.catch(() => null);
	}

	/**
	 * Continues after a step whose branch finished, climbing out of the blocks around it until
	 * the list the run began in is done.
	 */
	private async _continueAfter(stepPath: string, root: string): Promise<void> {
		let path = stepPath;

		for (;;) {
			const separator = path.lastIndexOf(".");
			const listPath = path.slice(0, separator);
			const index = Number(path.slice(separator + 1));

			if ((await this.execute(this._findList(listPath), listPath, index + 1)) === "stop")
				return;
			if (listPath === root) return;

			// The list belongs to a step; continue after that step. A case or button branch is
			// matched first, since its path also ends in "steps".
			const branch = /^(.*)\.(?:cases|choices)\.\d+\.steps$/.exec(listPath);
			const owner = branch ?? /^(.*)\.(?:then|else|default|steps|expired)$/.exec(listPath);
			if (!owner) return;
			path = owner[1]!;

			// A loop runs its remaining turns before the command continues after it.
			if (
				!branch &&
				listPath.endsWith(".steps") &&
				(await this._continueLoop(path)) === "stop"
			)
				return;
		}
	}

	/**
	 * Runs a loop's remaining turns after one of them paused and resumed.
	 *
	 * @param path The loop step's path.
	 * @returns Whether the command continues after the loop.
	 */
	private async _continueLoop(path: string): Promise<Flow> {
		const step = this._findStep(path);
		if (step.type !== "ForEach" && step.type !== "Repeat") return "continue";

		const next = (this._loops[path] ?? 0) + 1;
		return step.type === "ForEach"
			? this._forEach(step, path, next)
			: this._repeat(step, path, next);
	}

	/**
	 * Finds the compiled step at a path such as `steps.2.then.0`.
	 */
	private _findStep(path: string): CompiledCustomCommandStep {
		const separator = path.lastIndexOf(".");
		const step = this._findList(path.slice(0, separator))[Number(path.slice(separator + 1))];
		if (!step) throw new Error(`No step at "${path}".`);

		return step;
	}

	/**
	 * Finds the compiled list at a path such as `steps.2.then` or `steps.4.choices.1.steps`.
	 */
	private _findList(path: string): readonly CompiledCustomCommandStep[] {
		const segments = path.split(".");
		let list = this._input.steps;

		for (let index = 1; index < segments.length;) {
			const step = list[Number(segments[index])];
			const key = segments[index + 1];
			if (!step || !key) throw new Error(`No step list at "${path}".`);

			if (key === "cases" || key === "choices") {
				const branch = Number(segments[index + 2]);
				list =
					step.type === "Switch"
						? step.cases[branch]!.steps
						: (
								step as {
									branches: readonly (readonly CompiledCustomCommandStep[])[];
								}
							).branches[branch]!;
				index += 4;
				continue;
			}

			if (key === "expired") {
				list = (
					step as { branches: readonly (readonly CompiledCustomCommandStep[])[] }
				).branches.at(-1)!;
				index += 2;
				continue;
			}

			if (step.type === "If") list = key === "then" ? step.then : step.else;
			else if (step.type === "Switch") list = step.default;
			else
				list = (step as { branches: readonly (readonly CompiledCustomCommandStep[])[] })
					.branches[0]!;
			index += 2;
		}

		return list;
	}

	/**
	 * Runs one step.
	 */
	private async _executeStep(step: CompiledCustomCommandStep, path: string): Promise<Flow> {
		this.stepsRun++;

		switch (step.type) {
			case "Reply": {
				const id = await this._reply(step.response, step.source.ephemeral, "normal");
				this._setOutputs(step.source.id, { "message.id": id });
				return "continue";
			}

			case "Fail":
				await this._reply(step.response, null, "error");
				throw new RunEnd(
					CustomCommandRunStatus.Failed,
					"A Fail step ended the command."
				);

			case "Stop":
				return "stop";

			case "SendMessage": {
				const channelId = this._evaluateId(step.channel, "channel");
				const id = await this._sendToChannel(channelId, step.response);
				this._setOutputs(step.source.id, { "message.id": id });
				return "continue";
			}

			case "SetVariable":
				this._values[`vars.${step.source.name}`] = this._evaluate(step.value);
				return "continue";

			case "If":
				return isTruthy(this._evaluate(step.condition))
					? this.execute(step.then, `${path}.then`)
					: this.execute(step.else, `${path}.else`);

			case "Switch": {
				const value = this._evaluate(step.value);
				const index = step.cases.findIndex(entry =>
					entry.values.includes(value as never)
				);

				return index === -1
					? this.execute(step.default, `${path}.default`)
					: this.execute(step.cases[index]!.steps, `${path}.cases.${index}.steps`);
			}

			case "GetMember":
				await this._getMember(step.source.id, step.user);
				return "continue";

			case "GetInfractions":
				await this._getInfractions(step as never);
				return "continue";

			case "Punish":
				await this._punish(step);
				return "continue";

			case "AddRoles":
			case "RemoveRoles":
				await this._changeRoles(step);
				return "continue";

			default:
				return this._executeGeneric(step, path);
		}
	}

	/**
	 * Runs one of the steps compiled into the shared shape.
	 */
	private async _executeGeneric(
		step: Extract<CompiledCustomCommandStep, { type: GenericStepType }>,
		path: string
	): Promise<Flow> {
		const source = step.source as CustomCommandStep & Record<string, unknown>;
		const id = (field: string) => this._evaluateId(step.expressions[field]!, field);
		const text = (field: string) => this._renderText(step.texts[field]!);

		switch (step.type) {
			case "Wait": {
				const delay = Number(source.delay_ms);
				await sleep(delay);
				this.waitedMs += delay;
				this._deadline += delay;
				return "continue";
			}

			case "Prompt":
				await this._prompt(step, path);
				return "stop";

			case "Schedule":
				await this._schedule(step, path);
				return "continue";

			case "ForEach":
				return this._forEach(step, path);

			case "Repeat":
				return this._repeat(step, path);

			case "Leaderboard":
				await this._leaderboard(step, source);
				return "continue";

			case "Lookup": {
				const table = this._input.config.tables.find(
					entry => entry.name === source.table
				);
				const entries = table?.entries ?? [];
				const key = source.random ? "" : text("key").toLowerCase();
				const entry = source.random
					? entries[Math.floor(Math.random() * entries.length)]
					: entries.find(candidate => candidate.key.toLowerCase() === key);
				this._setOutputs(source.id, {
					found: entry !== undefined,
					key: entry?.key ?? null,
					value: entry?.value ?? null
				});
				return "continue";
			}

			case "Remember":
			case "Recall":
			case "Forget":
				await this._storedValue(step, source);
				return "continue";

			default:
				await this._action(step, source, id, text);
				return "continue";
		}
	}

	/**
	 * Runs a step that acts on Discord or an infraction, recording ok and error.
	 */
	private async _action(
		step: Extract<CompiledCustomCommandStep, { type: GenericStepType }>,
		source: CustomCommandStep & Record<string, unknown>,
		id: (field: string) => string,
		text: (field: string) => string
	): Promise<void> {
		const { config, executor } = this._input;
		const auditReason = `Custom command "${this._input.command.name}" run by ${executor.user.username}.`;
		let error: string | null = null;
		let infraction: Infraction | null = null;
		let messageId: string | null = null;

		this._countAction();

		try {
			switch (step.type) {
				case "DirectMessage": {
					const body = this._render(step.response!);
					if (!body) break;

					this._countMessage();
					const channel = await client.createDMChannel(id("user"));
					messageId = (await client.createChannelMessage(channel.id, body)).id;
					break;
				}

				case "ManageMessage": {
					const channelId = id("channel");
					const message = id("message");

					if (source.action === "Delete") {
						await MessageDeletions.deleteAnnounced(message, null, () =>
							client.deleteChannelMessage(channelId, message, {
								reason: auditReason
							})
						);
						AuditLog.record({
							guildId: this._input.config.id,
							action: "message_deleted",
							actor: {
								type: AuditActorType.Moderator,
								id: this._input.executor.id,
								name: this._input.command.name
							},
							channelId,
							count: 1
						});
					} else if (source.action === "Pin")
						await client.pinChannelMessage(channelId, message, {
							reason: auditReason
						});
					else
						await client.unpinChannelMessage(channelId, message, {
							reason: auditReason
						});
					break;
				}

				case "EditMessage": {
					const body = this._render(step.response!);
					if (body)
						await client.editChannelMessage(id("channel"), id("message"), body);
					break;
				}

				case "SetNickname":
					await client.editGuildMember(
						config.id,
						id("user"),
						{ nick: text("nickname") || null },
						{ reason: auditReason }
					);
					break;

				case "Timeout": {
					const duration = text("duration");
					const ms = duration ? parseDuration(duration) : null;
					if (duration && (ms === null || ms < 60_000 || ms > MaximumMuteDuration)) {
						error = "Use a timeout from 1 minute to 28 days.";
						break;
					}

					await client.editGuildMember(
						config.id,
						id("user"),
						{
							communication_disabled_until: ms
								? timeoutUntil(new Date(Date.now() + ms))
								: null
						},
						{ reason: auditReason }
					);
					break;
				}

				case "UpdateInfraction":
					({ infraction, error } = await this._updateInfraction(
						this._evaluateRecordId(step.expressions.infraction!, "infraction"),
						text("reason"),
						text("duration")
					));
					break;

				case "DeleteInfraction": {
					const found = await InfractionManager.getGuildInfraction(
						config.id,
						this._evaluateRecordId(step.expressions.infraction!, "infraction")
					);
					if (!found) {
						error = "That infraction doesn't exist in this server.";
						break;
					}

					const undone = source.undo
						? await undoInfractionPunishment(found, executor, auditReason, config)
						: null;
					const deleted = await InfractionManager.deleteGuildInfraction(
						config.id,
						found.id
					);

					if (deleted)
						AuditLog.record(
							deletedInfractionEvent(
								deleted,
								{
									type: AuditActorType.Moderator,
									id: executor.id,
									name: this._input.command.name
								},
								undone === "undone",
								null
							)
						);
					break;
				}
			}
		} catch (caught) {
			if (caught instanceof RunEnd) throw caught;
			if (!isDiscordFailure(caught)) throw caught;

			error = describeActionFailure(step.type);
		}

		this._setOutputs(source.id, {
			ok: error === null,
			error,
			...(step.type === "DirectMessage" ? { "message.id": messageId } : {})
		});
		if (infraction) this._setInfraction(source.id, infraction);

		if (error === null || source.on_error === "continue") return;

		await this.replyFailure(error);
		throw new RunEnd(CustomCommandRunStatus.Failed, error);
	}

	/**
	 * Changes an infraction's reason and expiration; empty text leaves that part as it is.
	 */
	private async _updateInfraction(
		infractionId: number,
		reason: string,
		duration: string
	): Promise<{ infraction: Infraction | null; error: string | null }> {
		const { config, executor } = this._input;
		let infraction = await InfractionManager.getGuildInfraction(config.id, infractionId);
		if (!infraction)
			return { infraction: null, error: "That infraction doesn't exist in this server." };

		if (duration) {
			const isPermanent = PermanentExpirationRegex.test(duration);
			const ms = isPermanent ? null : parseDuration(duration);

			if (!isPermanent && (ms === null || ms <= 0))
				return {
					infraction: null,
					error: "Use a duration such as 1h or 7d, or permanent."
				};
			if (infraction.action === "Mute" && (isPermanent || ms! > MaximumMuteDuration))
				return { infraction: null, error: "Mutes can last up to 28 days." };

			infraction = await updateInfractionExpiration({
				infraction,
				expiresAt: ms === null ? null : new Date(Date.now() + ms),
				executor,
				reason: null,
				config
			});
		}

		if (reason)
			infraction =
				(await InfractionManager.updateInfractionReason(
					config.id,
					infraction.id,
					reason
				)) ?? infraction;

		return { infraction, error: null };
	}

	/**
	 * Reads, stores, or removes a value kept between runs.
	 */
	private async _storedValue(
		step: Extract<CompiledCustomCommandStep, { type: GenericStepType }>,
		source: CustomCommandStep & Record<string, unknown>
	): Promise<void> {
		const guildId = this._input.config.id;
		const scopeId =
			source.scope === "server"
				? "server"
				: this._evaluateId(step.expressions.user!, "member");
		const key = this._renderText(step.texts.key!);
		const where = { guild_id: guildId, scope_id: scopeId, key };

		if (step.type === "Recall") {
			const row = await database
				.selectFrom("CustomCommandValue")
				.select("value")
				.where("guild_id", "=", guildId)
				.where("scope_id", "=", scopeId)
				.where("key", "=", key)
				.executeTakeFirst();

			this._setOutputs(source.id, { found: row !== undefined, value: row?.value ?? null });
			return;
		}

		if (step.type === "Forget") {
			await database
				.deleteFrom("CustomCommandValue")
				.where("guild_id", "=", guildId)
				.where("scope_id", "=", scopeId)
				.where("key", "=", key)
				.execute();
			return;
		}

		const value = this._evaluate(step.expressions.value!);
		const { count } = await database
			.selectFrom("CustomCommandValue")
			.select(eb => eb.fn.countAll<number>().as("count"))
			.where("guild_id", "=", guildId)
			.executeTakeFirstOrThrow();

		const exists = await database
			.selectFrom("CustomCommandValue")
			.select("key")
			.where("guild_id", "=", guildId)
			.where("scope_id", "=", scopeId)
			.where("key", "=", key)
			.executeTakeFirst();

		if (!exists && Number(count) >= MaximumStoredValues)
			throw new RunEnd(
				CustomCommandRunStatus.Errored,
				`This server already stores ${MaximumStoredValues} values. Forget some first.`
			);

		if (source.operation === "add") {
			const amount = String(Number(value) || 0);
			await database
				.insertInto("CustomCommandValue")
				.values({ ...where, value: amount, updated_at: new Date() })
				.onConflict(conflict =>
					conflict.columns(["guild_id", "scope_id", "key"]).doUpdateSet({
						// Adding in the database keeps simultaneous presses from losing a count.
						value: sql<string>`(case when "CustomCommandValue"."value" ~ ${NumericPattern} then cast("CustomCommandValue"."value" as numeric) else 0 end + cast(${amount} as numeric))::text`,
						updated_at: new Date()
					})
				)
				.execute();
			return;
		}

		const text = value === null || value === undefined ? "" : String(value);
		await database
			.insertInto("CustomCommandValue")
			.values({ ...where, value: text, updated_at: new Date() })
			.onConflict(conflict =>
				conflict
					.columns(["guild_id", "scope_id", "key"])
					.doUpdateSet({ value: text, updated_at: new Date() })
			)
			.execute();
	}

	/**
	 * Sends a prompt and pauses the run until one of its buttons is pressed.
	 */
	private async _prompt(
		step: Extract<CompiledCustomCommandStep, { type: GenericStepType }>,
		path: string
	): Promise<void> {
		const source = step.source as PromptStep;
		const body = this._render(step.response!);
		if (!body)
			throw new RunEnd(CustomCommandRunStatus.Errored, "The prompt's message is empty.");

		const sessionId = randomUUID().replace(/-/g, "");
		if (source.id !== null) this._values[`steps.${source.id}.session`] = sessionId;

		const buttons: SavedButton[] = source.choices.map((choice, index) => ({
			label:
				(step.texts[`choices.${index}.label`]
					? this._renderText(step.texts[`choices.${index}.label`]!)
					: ""
				).slice(0, 80) || choice.label.slice(0, 80),
			style: choice.style,
			disabled: isTruthy(this._evaluate(step.expressions[`choices.${index}.disabled`]!)),
			description: step.texts[`choices.${index}.description`]
				? this._renderText(step.texts[`choices.${index}.description`]!).slice(0, 100)
				: undefined
		}));
		const menu: SavedMenu | undefined =
			source.input === "menu"
				? {
						placeholder: source.placeholder.slice(0, 150),
						min: Math.min(source.min_choices, buttons.length),
						max: Math.min(source.max_choices, buttons.length)
					}
				: undefined;
		const rows = menu
			? [createPromptMenu(buttons, menu, `ccm:${sessionId}`)]
			: createPromptRows(buttons, source.columns, index => `ccp:${sessionId}:${index}`);
		const components = [...(body.components ?? []), ...rows];
		if (components.length > 5)
			throw new RunEnd(
				CustomCommandRunStatus.Errored,
				"The prompt's message and buttons need more than Discord's 5 rows."
			);

		// In a loop, a prompt can take over its own message from the previous turn, like a board.
		// Only its own: a different prompt's message, such as a private one, stays as it is.
		const { replier, entry } = this._input;
		const isInPlace =
			source.in_place &&
			replier.editSource !== undefined &&
			(entry.kind === "resume" || entry.kind === "press") &&
			entry.promptPath === path;
		this._countMessage();
		const messageId = isInPlace
			? await replier.editSource!({ ...body, components: components as never })
			: await replier.send(
					{ ...body, components: components as never },
					{ ephemeral: source.ephemeral, type: "normal" }
				);

		await this._saveSession({
			id: sessionId,
			kind: CustomCommandSessionKind.Prompt,
			path,
			messageId,
			allowedUserId:
				source.allowed === "member"
					? this._evaluateId(step.expressions.allowed_user!, "member")
					: source.allowed === "executor"
						? this._input.executor.id
						: null,
			dueAt: new Date(Date.now() + source.expires_after_ms),
			// The message's own components come back once the buttons are done, and the token
			// lets Repaint edit a private prompt while Discord still allows it.
			prompt: {
				components: body.components ?? [],
				webhook: replier.webhook,
				sentAt: Date.now(),
				buttons,
				columns: source.columns,
				menu,
				isOriginal: isInPlace
			}
		});

		throw new RunEnd(CustomCommandRunStatus.Paused, "Waiting for a prompt's button.");
	}

	/**
	 * Saves steps to run later, with the variables as they are now.
	 */
	private async _schedule(
		step: Extract<CompiledCustomCommandStep, { type: GenericStepType }>,
		path: string
	): Promise<void> {
		const delay = parseDuration(String((step.source as { delay: string }).delay))!;

		await this._saveSession({
			id: randomUUID().replace(/-/g, ""),
			kind: CustomCommandSessionKind.Schedule,
			path,
			messageId: null,
			allowedUserId: null,
			dueAt: new Date(Date.now() + delay)
		});
	}

	/**
	 * Runs steps once for each item of a list.
	 */
	private async _forEach(
		step: CompiledCustomCommandStep,
		path: string,
		from = 0
	): Promise<Flow> {
		const { source, branches } = step as Extract<
			CompiledCustomCommandStep,
			{ type: GenericStepType }
		>;
		const { list, as, limit } = source as { list: string; as: string; limit: number };
		const items = this._values[list];
		if (!Array.isArray(items)) return "continue";

		for (let index = from; index < Math.min(items.length, limit); index++) {
			// A prompt inside the loop saves this, so pressing it continues the right item.
			this._loops[path] = index;
			// A list of text holds plain text; other lists hold items with fields.
			const item = items[index];
			const fields =
				typeof item === "object" && item !== null
					? Object.entries(item as Record<string, unknown>)
					: [["value", item] as const];
			for (const [name, value] of fields) this._values[`${as}.${name}`] = value;

			if ((await this.execute(branches[0]!, `${path}.steps`)) === "stop") return "stop";
		}

		return "continue";
	}

	/**
	 * Runs steps while a condition holds, up to the step's limit.
	 */
	private async _repeat(step: CompiledCustomCommandStep, path: string, from = 0): Promise<Flow> {
		const { source, branches, expressions } = step as Extract<
			CompiledCustomCommandStep,
			{ type: GenericStepType }
		>;
		const { limit } = source as { limit: number };

		for (let turn = from; turn < limit; turn++) {
			this._checkLimits();
			if (!isTruthy(this._evaluate(expressions.condition!))) break;

			this._loops[path] = turn;
			if ((await this.execute(branches[0]!, `${path}.steps`)) === "stop") return "stop";
		}

		return "continue";
	}

	/**
	 * Ranks members by a number stored for each of them under a key.
	 */
	private async _leaderboard(
		step: Extract<CompiledCustomCommandStep, { type: GenericStepType }>,
		source: CustomCommandStep & Record<string, unknown>
	): Promise<void> {
		const { order, limit } = source as unknown as {
			order: "highest" | "lowest";
			limit: number;
		};
		const rows = await database
			.selectFrom("CustomCommandValue")
			.select(["scope_id", "value"])
			.where("guild_id", "=", this._input.config.id)
			.where("key", "=", this._renderText(step.texts.key!))
			.where("scope_id", "!=", "server")
			.where(sql<boolean>`"value" ~ ${NumericPattern}`)
			.orderBy(sql`cast("value" as numeric)`, order === "highest" ? "desc" : "asc")
			.orderBy("updated_at")
			.limit(limit)
			.execute();

		const entries = rows.map((row, index) => ({
			rank: index + 1,
			user_id: row.scope_id,
			user_mention: `<@${row.scope_id}>`,
			value: row.value
		}));

		this._setOutputs(source.id as string | null, { count: entries.length, entries });
	}

	/**
	 * The list this run began in, where a run continuing from a session it saves stops.
	 */
	private _rootPath(): string {
		const { entry } = this._input;

		switch (entry.kind) {
			case "start":
				return "steps";
			case "scheduled":
				return `${entry.schedulePath}.steps`;
			case "resume":
				return entry.root;
			case "press":
				return `${entry.promptPath}.choices.${entry.choice}.steps`;
			case "expire":
				return entry.continues ? entry.root : `${entry.promptPath}.expired`;
		}
	}

	/**
	 * Stores the run so it can continue later.
	 */
	private async _saveSession(data: {
		id: string;
		kind: CustomCommandSessionKind;
		path: string;
		messageId: Snowflake | null;
		allowedUserId: Snowflake | null;
		dueAt: Date;
		prompt?: SavedPrompt;
	}): Promise<void> {
		const root = this._rootPath();

		await database
			.insertInto("CustomCommandSession")
			.values({
				id: data.id,
				guild_id: this._input.config.id,
				command_name: this._input.command.name,
				definition_hash: this._input.definitionHash,
				kind: data.kind,
				step_path: data.path,
				values: JSON.stringify({
					variables: this._values,
					root,
					prompt: data.prompt ?? null,
					loops: this._loops
				}),
				executor_id: this._input.executor.id,
				channel_id: this._input.channel.id,
				message_id: data.messageId,
				allowed_user_id: data.allowedUserId,
				due_at: data.dueAt
			})
			.execute();
	}

	/**
	 * Renders a message and sends it as a reply.
	 */
	private async _reply(
		response: CompiledResponse,
		ephemeral: boolean | null,
		type: "normal" | "error"
	): Promise<Snowflake | null> {
		const body = this._render(response);
		if (!body) return null;

		this._countMessage();
		return this._input.replier.send(body, { ephemeral, type });
	}

	/**
	 * Sends a message to a channel in the server.
	 */
	private async _sendToChannel(
		channelId: Snowflake,
		response: CompiledResponse
	): Promise<Snowflake | null> {
		const body = this._render(response);
		if (!body) return null;

		this._countMessage();
		this._countAction();

		const channel = await client.fetchChannel(channelId).catch(error => {
			if (isDiscordNotFoundError(error)) return null;
			throw error;
		});
		if (!channel?.isGuildBased() || channel.guildId !== this._input.config.id)
			throw new RunEnd(
				CustomCommandRunStatus.Errored,
				`The channel ${channelId} isn't in this server.`
			);

		try {
			return (await client.createChannelMessage(channelId, body)).id;
		} catch {
			throw new RunEnd(
				CustomCommandRunStatus.Errored,
				`Repaint couldn't send a message in <#${channelId}>. Check its permissions there.`
			);
		}
	}

	/**
	 * Looks up a member and stores their details.
	 */
	private async _getMember(id: string | null, expression: CompiledExpression): Promise<void> {
		const userId = this._evaluateId(expression, "user", false);
		const member = userId ? await this._fetchMember(userId) : null;

		if (id === null) return;

		this._values[`steps.${id}.found`] = member !== null;
		if (member)
			Object.assign(
				this._values,
				createMemberVariablesWithPrefix(`steps.${id}.member.`, member)
			);
	}

	/**
	 * Reads a member's infractions, newest first.
	 */
	private async _getInfractions(step: {
		source: {
			id: string | null;
			limit: number;
			actions: readonly string[];
			include_inactive: boolean;
		};
		user: CompiledExpression;
	}): Promise<void> {
		const source = step.source;
		const userId = this._evaluateId(step.user, "user");
		let query = database
			.selectFrom("Infraction")
			.selectAll()
			.where("guild_id", "=", this._input.config.id)
			.where("target_id", "=", userId)
			.orderBy("created_at", "desc")
			.orderBy("id", "desc")
			.limit(source.limit);

		if (source.actions.length)
			query = query.where("action", "in", [...source.actions] as never);
		if (!source.include_inactive)
			query = query.where(eb =>
				eb.or([eb("expires_at", "is", null), eb("expires_at", ">", new Date())])
			);

		const infractions = await query.execute();
		const executorIds = [...new Set(infractions.map(infraction => infraction.executor_id))];
		const executors = await resolveInfractionListExecutors(
			this._input.config.id,
			executorIds
		);

		if (source.id === null) return;

		this._values[`steps.${source.id}.count`] = infractions.length;
		this._values[`steps.${source.id}.infractions`] = infractions.map(infraction =>
			createInfractionListEntry(infraction, executors.get(infraction.executor_id)!)
		);
	}

	/**
	 * Issues an infraction through the normal moderation workflow.
	 */
	private async _punish(
		step: Extract<CompiledCustomCommandStep, { type: "Punish" }>
	): Promise<void> {
		const { source } = step;
		const userId = this._evaluateId(step.user, "user");
		const reason = this._renderText(step.reason) || null;
		const expiration = this._renderText(step.duration) || null;
		const { config, executor } = this._input;
		// The command's reason is built from a template that can quote a message, so the audit log
		// names the command and keeps no reason.
		const actor: AuditActor = {
			type: AuditActorType.Moderator,
			id: executor.id,
			name: this._input.command.name,
			isReasonHidden: true
		};

		this._countAction();

		let result: { response: ResponseRenderResult; infraction: Infraction | null } | null =
			null;

		if (source.action === "Unban") {
			const target = await client.fetchUser(userId).catch(() => null);
			if (target) result = await unban({ target, executor, reason, config, actor });
		} else if (source.action === "Ban") {
			// A ban works on someone who isn't in the server, such as banning them before they join.
			const target =
				(await this._fetchMember(userId)) ??
				(await client.fetchUser(userId).catch(() => null));
			if (target)
				result = await ban({ target, executor, reason, config, expiration, actor });
		} else {
			const target = await this._fetchMember(userId);

			if (target) {
				const data = { target, executor, reason, config, expiration, actor };
				const punish = { Warn: warn, Mute: mute, Kick: kick, Unmute: unmute }[
					source.action
				];
				result = await punish(data);
			}
		}

		const error = result
			? result.infraction
				? null
				: describeResponse(result.response)
			: source.action === "Unban" || source.action === "Ban"
				? "That user doesn't exist."
				: "That member isn't in this server.";

		this._setOutputs(source.id, { ok: error === null, error });
		if (result?.infraction) this._setInfraction(source.id, result.infraction);

		if (error === null) {
			if (source.respond && result) await this._sendRendered(result.response, "normal");
			return;
		}

		if (source.on_error === "continue") return;

		if (result) await this._sendRendered(result.response, "error");
		else await this.replyFailure(error);

		throw new RunEnd(CustomCommandRunStatus.Failed, error);
	}

	/**
	 * Adds or removes roles from a member.
	 */
	private async _changeRoles(
		step: Extract<CompiledCustomCommandStep, { type: "AddRoles" | "RemoveRoles" }>
	): Promise<void> {
		const { source } = step;
		const userId = this._evaluateId(step.user, "user");
		const member = await this._fetchMember(userId);

		this._countAction();

		let error: string | null = null;

		if (!member) {
			error = "That member isn't in this server.";
		} else {
			try {
				await applyRoleAction({
					guildId: this._input.config.id,
					member,
					type: source.type,
					roles: source.roles,
					reason: `Custom command "${this._input.command.name}" run by ${this._input.executor.user.username}.`
				});
			} catch (caught) {
				if (!(caught instanceof BotOperationError)) throw caught;
				error = caught.message;
			}
		}

		this._setOutputs(source.id, { ok: error === null, error });
		if (error === null || source.on_error === "continue") return;

		await this.replyFailure(error);
		throw new RunEnd(CustomCommandRunStatus.Failed, error);
	}

	/**
	 * Sends a response rendered by Repaint's own moderation workflow.
	 */
	private async _sendRendered(
		response: ResponseRenderResult,
		type: "normal" | "error"
	): Promise<void> {
		if (response.status !== "ready") return;

		this._countMessage();
		await this._input.replier.send(response.body, { ephemeral: null, type });
	}

	/**
	 * Renders a step's message with the current variables.
	 *
	 * @returns The message, or null when it renders empty.
	 */
	private _render(response: CompiledResponse): ResponseBody | null {
		const result = this._input.config.renderCustomCommandMessage(
			response,
			`custom_commands.${this._input.command.name}`,
			this._fillMissing(response)
		);

		if (result.status === "ready") return result.body;
		if (result.status === "skipped") return null;

		throw new RunEnd(CustomCommandRunStatus.Errored, result.diagnostic.message);
	}

	/**
	 * Renders interpolated text, such as a reason.
	 */
	private _renderText(response: CompiledResponse): string {
		return (this._render(response)?.content ?? "").trim();
	}

	/**
	 * Gives every variable a message reads a value, using null or an empty list for those set
	 * only on branches that did not run.
	 */
	private _fillMissing(response: CompiledResponse): Record<string, unknown> {
		const values: Record<string, unknown> = {};

		response.variableNames.forEach((name, index) => {
			if (Object.hasOwn(this._values, name)) {
				values[name] = this._values[name];
				return;
			}

			values[name] =
				response.variableDefinitions[index]!.type === "collection" ? [] : null;
		});

		return values;
	}

	/**
	 * Evaluates an expression with the current variables.
	 */
	private _evaluate(expression: CompiledExpression): unknown {
		try {
			return evaluateExpression(expression, this._values);
		} catch (error) {
			throw new RunEnd(CustomCommandRunStatus.Errored, (error as Error).message);
		}
	}

	/**
	 * Evaluates an expression that must produce a Discord ID.
	 *
	 * @param expression The expression.
	 * @param noun What the ID is for, in messages.
	 * @param isRequired Whether a missing ID ends the run.
	 */
	/**
	 * Evaluates one of Repaint's own record IDs, such as an infraction's, ending the run when it
	 * isn't one.
	 */
	private _evaluateRecordId(expression: CompiledExpression, noun: string): number {
		const value = this._evaluate(expression);
		const id = parseRecordId(typeof value === "number" ? String(value) : null);

		if (id === null)
			throw new RunEnd(
				CustomCommandRunStatus.Errored,
				value === null
					? `No ${noun} was given.`
					: `"${String(value)}" isn't a ${noun} ID.`
			);

		return id;
	}

	private _evaluateId(expression: CompiledExpression, noun: string, isRequired?: true): string;
	private _evaluateId(
		expression: CompiledExpression,
		noun: string,
		isRequired: false
	): string | null;
	private _evaluateId(
		expression: CompiledExpression,
		noun: string,
		isRequired = true
	): string | null {
		const value = this._evaluate(expression);
		const id = typeof value === "string" && /^\d{17,20}$/.test(value) ? value : null;

		if (id === null && isRequired)
			throw new RunEnd(
				CustomCommandRunStatus.Errored,
				value === null
					? `No ${noun} was given.`
					: `"${String(value)}" isn't a ${noun} ID.`
			);

		return id;
	}

	/**
	 * Fetches a server member, or null when they aren't in the server.
	 */
	private async _fetchMember(userId: string): Promise<Member | null> {
		try {
			return await client.fetchGuildMember(this._input.config.id, userId);
		} catch (error) {
			if (isDiscordNotFoundError(error)) return null;
			throw error;
		}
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
	 * Stores an infraction's details under `steps.<id>.infraction.`.
	 */
	private _setInfraction(id: string | null, infraction: Infraction): void {
		if (id === null) return;

		for (const [name, value] of Object.entries(createInfractionVariables(infraction)))
			this._values[`steps.${id}.infraction.${name.replace(/^infraction_/, "")}`] = value;
	}

	/**
	 * Stops runs that take too long or run too many steps.
	 */
	private _checkLimits(): void {
		if (this.stepsRun >= MaximumStepsRun)
			throw new RunEnd(
				CustomCommandRunStatus.Errored,
				`The command ran more than ${MaximumStepsRun} steps.`
			);
		if (Date.now() > this._deadline)
			throw new RunEnd(CustomCommandRunStatus.Errored, "The command took too long.");
	}

	/**
	 * Counts an action against the run's limit.
	 */
	private _countAction(): void {
		if (++this._actions > MaximumActions)
			throw new RunEnd(
				CustomCommandRunStatus.Errored,
				`The command performed more than ${MaximumActions} actions.`
			);
	}

	/**
	 * Counts a message against the run's limit.
	 */
	private _countMessage(): void {
		if (++this._messages > MaximumMessages)
			throw new RunEnd(
				CustomCommandRunStatus.Errored,
				`The command sent more than ${MaximumMessages} messages.`
			);
	}
}

/**
 * Checks whether an error came from Discord rejecting a request, as opposed to a bug.
 */
function isDiscordFailure(error: unknown): boolean {
	return (
		error instanceof Error &&
		("status" in error || "code" in error || error.name.includes("DiscordAPIError"))
	);
}

/**
 * Explains a rejected action in plain words.
 */
function describeActionFailure(type: GenericStepType): string {
	switch (type) {
		case "DirectMessage":
			return "Repaint couldn't message them. They may not accept direct messages.";
		case "ManageMessage":
		case "EditMessage":
			return "Repaint couldn't change that message. It may not exist, or Repaint lacks permissions in its channel.";
		case "SetNickname":
		case "Timeout":
			return "Repaint couldn't change that member. Their role may be above Repaint's, or Repaint lacks permissions.";
		default:
			return "Discord rejected the action.";
	}
}

/**
 * Extracts plain text from a rendered response, for `steps.<id>.error`.
 *
 * @param response The rendered response.
 * @returns Its text, or a fallback when it has none.
 */
function describeResponse(response: ResponseRenderResult): string {
	if (response.status !== "ready") return "The action failed.";

	const { content, embeds } = response.body;
	const embed = embeds?.[0];

	return content || embed?.description || embed?.title || "The action failed.";
}
