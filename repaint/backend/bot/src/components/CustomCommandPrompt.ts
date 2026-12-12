import { LabelBuilder, ModalBuilder, TextInputBuilder } from "@discordjs/builders";
import { TextInputStyle } from "@discordjs/core";
import { PromptStep } from "@repaint/config";
import { CustomCommandSession, CustomCommandSessionKind } from "@repaint/database";
import { sql } from "kysely";
import {
	createExecutorMemberVariables,
	createMemberVariablesWithPrefix,
	ResponseRenderResult
} from "@repaint/responses";
import { FollowUpReplier } from "@lib/custom-commands/Replies.js";
import {
	createPromptMenu,
	createPromptRows,
	readSavedSession,
	RunEntry
} from "@lib/custom-commands/Runner.js";
import { isDiscordNotFoundError } from "@lib/Utils.js";
import { database } from "@root/Runtime.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Component, ComponentInteraction } from "@handlers/Components.js";
import { CustomCommand } from "@handlers/GuildCommands.js";

export default class CustomCommandPrompt extends Component {
	public constructor() {
		super({ matches: /^cc(?:[pf]:[a-f0-9]{32}:\d{1,2}|m:[a-f0-9]{32})$/ });
	}

	public async execute(
		interaction: ComponentInteraction,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const [prefix, sessionId, position] = interaction.customId.split(":") as [
			string,
			string,
			string | undefined
		];
		const chosen =
			prefix === "ccm"
				? (interaction.isStringSelectMenu() ? interaction.values : [])
						.map(Number)
						.sort((left, right) => left - right)
				: [Number(position)];
		const choiceIndex = chosen[0] ?? -1;
		const member = interaction.member;

		const session = await database
			.selectFrom("CustomCommandSession")
			.selectAll()
			.where("id", "=", sessionId)
			.where("kind", "=", CustomCommandSessionKind.Prompt)
			.executeTakeFirst();

		const command = session
			? config.customCommands.find(candidate => candidate.name === session.command_name)
			: undefined;
		const variables = {
			command_name: session?.command_name ?? "command",
			...createExecutorMemberVariables(member)
		};
		const expired = (): ResponseRenderResult =>
			command
				? command.renderMessage(config, "expired", variables)
				: config.render("command.prompt_expired", variables);

		const isCurrent =
			session !== undefined &&
			command !== undefined &&
			session.definition_hash === command.definitionHash &&
			session.due_at.getTime() > Date.now();
		if (!isCurrent) return expired();

		const isAllowed = session.allowed_user_id
			? session.allowed_user_id === member.id
			: await config.canExecuteApplicationCommand(member, command.name);
		if (!isAllowed) return command.renderMessage(config, "not_allowed", variables);

		const prompt = command.findPrompt(session.step_path);
		const choice = prompt?.choices[choiceIndex];
		if (!prompt || !choice || chosen.some(index => !prompt.choices[index])) return expired();

		const choices = chosen.length > 1 ? chosen : undefined;

		// A button with a form asks first; the session continues when the form is submitted.
		if (prefix === "ccp" && choice.form) {
			await this.client.createModal(
				interaction,
				createForm(sessionId, choiceIndex, choice.form)
			);
			return null;
		}

		if (prompt.presses === "many") {
			// Each member presses once, recorded in the database so two quick presses can't
			// both count.
			const pressed = prompt.once_per_member
				? await database
						.updateTable("CustomCommandSession")
						.set({
							pressed_by: sql<
								string[]
							>`array_append("pressed_by", ${member.id})`
						})
						.where("id", "=", sessionId)
						.where("due_at", ">", new Date())
						.where(sql<boolean>`not (${member.id} = any("pressed_by"))`)
						.returningAll()
						.executeTakeFirst()
				: session;
			if (!pressed)
				return session.pressed_by.includes(member.id)
					? command.renderMessage(config, "already_pressed", variables)
					: expired();

			// The buttons stay, so the next member can press too.
			await this.client.deferInteractionUpdate(interaction, {});

			return this._continue({
				config,
				command,
				prompt,
				session: pressed,
				interaction,
				chosen,
				variables,
				entry: {
					kind: "press",
					promptPath: pressed.step_path,
					choice: choiceIndex,
					choices
				}
			});
		}

		// Claiming the session first means a second press can't run the same branch again.
		const claimed = await database
			.deleteFrom("CustomCommandSession")
			.where("id", "=", sessionId)
			.returningAll()
			.executeTakeFirst();
		if (!claimed) return expired();

		const saved = readSavedSession(claimed.values);

		// The message keeps its own components; only Repaint's buttons or menu are disabled.
		const options =
			saved.prompt?.buttons ??
			prompt.choices.map(entry => ({
				label: entry.label,
				style: entry.style,
				disabled: false
			}));

		await this.client.updateInteractionMessage(interaction, {
			components: [
				...(saved.prompt?.components ?? []),
				...(saved.prompt?.menu
					? [createPromptMenu(options, saved.prompt.menu, "ccm:done", chosen)]
					: createPromptRows(
							options,
							saved.prompt?.columns ?? 5,
							index => `ccp:done:${index}`,
							choiceIndex
						))
			] as never
		});

		return this._continue({
			config,
			command,
			prompt,
			session: claimed,
			interaction,
			chosen,
			variables,
			entry: {
				kind: "resume",
				promptPath: claimed.step_path,
				choice: choiceIndex,
				choices,
				root: saved.root
			}
		});
	}

	/**
	 * Runs the pressed button's steps as the member the prompt acts as.
	 */
	private async _continue(data: {
		config: GuildConfig;
		command: CustomCommand;
		prompt: PromptStep;
		session: CustomCommandSession;
		interaction: ComponentInteraction;
		chosen: readonly number[];
		variables: Record<string, unknown>;
		entry: RunEntry;
	}): Promise<ResponseRenderResult | null> {
		const { config, command, prompt, session, interaction, chosen } = data;
		const member = interaction.member;
		const saved = readSavedSession(session.values);

		const channel = await this.client.fetchChannel(session.channel_id).catch(error => {
			if (isDiscordNotFoundError(error)) return null;
			throw error;
		});
		if (!channel?.isGuildBased()) return null;

		// The prompt decides who the next steps act as; the member who ran it must still have access.
		const executor =
			prompt.act_as === "executor" && session.executor_id !== member.id
				? await this.client
						.fetchGuildMember(config.id, session.executor_id)
						.catch(() => null)
				: member;
		if (!executor || !(await config.canExecuteApplicationCommand(executor, command.name)))
			return command.renderMessage(config, "not_allowed", data.variables as never);

		await command.continueRun({
			config,
			executor,
			channel,
			values: { ...saved.variables, ...promptOutputs(prompt, chosen, interaction) },
			loops: saved.loops,
			entry: data.entry,
			replier: new FollowUpReplier({ interaction, config, commandName: command.name })
		});

		return null;
	}
}

/**
 * Builds the form a prompt choice opens.
 */
function createForm(
	sessionId: string,
	choiceIndex: number,
	form: NonNullable<PromptStep["choices"][number]["form"]>
) {
	const labels = form.fields.map(field => {
		const input = new TextInputBuilder()
			.setCustomId(field.name)
			.setStyle(
				field.style === "paragraph" ? TextInputStyle.Paragraph : TextInputStyle.Short
			)
			.setRequired(field.required);

		if (field.placeholder) input.setPlaceholder(field.placeholder);
		if (field.min_length !== null) input.setMinLength(field.min_length);
		if (field.max_length !== null) input.setMaxLength(field.max_length);

		return new LabelBuilder().setLabel(field.label).setTextInputComponent(input);
	});

	return new ModalBuilder()
		.setCustomId(`ccf:${sessionId}:${choiceIndex}`)
		.setTitle(form.title)
		.addLabelComponents(...labels)
		.toJSON();
}

/**
 * The prompt's outputs: the choices, who made them, and the form's answers.
 */
function promptOutputs(
	prompt: PromptStep,
	chosen: readonly number[],
	interaction: ComponentInteraction
): Record<string, unknown> {
	if (prompt.id === null) return {};

	const prefix = `steps.${prompt.id}.`;
	const choice = prompt.choices[chosen[0]!]!;
	const fields = new Set(
		prompt.choices.flatMap(entry => entry.form?.fields.map(field => field.name) ?? [])
	);
	const answers: Record<string, unknown> = {};

	for (const name of fields) {
		const isAnswered =
			interaction.isModalSubmit() &&
			choice.form?.fields.some(field => field.name === name);
		answers[`${prefix}form.${name}`] = isAnswered
			? interaction.fields.getTextInputValue(name).trim() || null
			: null;
	}

	return {
		[`${prefix}choice`]: choice.value,
		[`${prefix}choices`]: chosen.map(index => prompt.choices[index]!.value),
		[`${prefix}choice.label`]: choice.label,
		...createMemberVariablesWithPrefix(`${prefix}user.`, interaction.member),
		...answers
	};
}
