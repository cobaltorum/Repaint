import {
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ApplicationIntegrationType,
	ButtonStyle,
	ComponentType,
	InteractionContextType,
	PermissionFlagsBits,
	RESTPostAPIApplicationCommandsJSONBody
} from "@discordjs/core";
import { RawFile } from "@discordjs/rest";
import { InfractionManagementNotification } from "@repaint/config";
import { Infraction, InfractionAction } from "@repaint/database";
import {
	ResponseBody,
	ResponseRenderResult,
	ResponseRenderVariables,
	createExecutorMemberVariables,
	createTargetMemberVariables,
	withControlRows
} from "@repaint/responses";
import { ChatInputCommandInteraction, GuildMessage, Member, User } from "@repaint/discord-core";
import ms from "ms";
import {
	createInfractionListEntry,
	resolveInfractionListExecutors,
	InfractionActions
} from "@lib/infractions/Management.js";
import { byModerator, AuditLog } from "@lib/AuditLog.js";
import { undoInfractionPunishment } from "@lib/infractions/Punishments.js";
import { sendLog } from "@lib/Logging.js";
import { captureError, formatUtcDate } from "@lib/Utils.js";
import { client } from "@root/Runtime.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { GuildConfig } from "@config/GuildConfig.js";
import { Args } from "@handlers/Arguments.js";
import { Command } from "@handlers/Commands.js";
import { InfractionManager } from "@lib/infractions/Infractions.js";

/** How long a confirmation can be answered, in milliseconds. */
const PromptLifetime = 60_000;

/** The most infractions a count can ask for. */
const MaximumCount = 1_000;

/** The longest reason Discord accepts in the audit log. */
const MaximumReasonLength = 512;

/** Which end of a member's history a count clears from. */
type ClearOrder = "latest" | "oldest";

/**
 * A clear waiting for its moderator to confirm or cancel it.
 */
interface PendingClear {
	readonly guildId: string;
	readonly executor: Member;
	readonly config: GuildConfig;
	readonly target: Member | User;
	readonly count: number | null;
	readonly order: ClearOrder;
	readonly undo: boolean;
	readonly reason: string | null;

	/** How many infractions the prompt said it would clear. */
	readonly promptedCount: number;
}

/**
 * Edits a sent confirmation.
 */
type PromptEditor = (body: ResponseBody) => Promise<unknown>;

/**
 * What a moderator asked to clear.
 */
interface ClearRequest {
	readonly target: Member | User;
	readonly count: number | null;
	readonly order: ClearOrder;
	readonly undo: boolean;
	readonly reason: string | null;
	readonly executor: Member;
	readonly config: GuildConfig;
}

export default class ClearInfractions extends Command {
	/**
	 * Clears waiting for confirmation, by the ID of the command that asked for them.
	 */
	private static readonly _pending = new Map<string, PendingClear>();

	public constructor() {
		super({
			name: "clear-infractions",
			category: "Moderation",
			examples: [
				"123456789012345678 Fresh start after an appeal",
				"123456789012345678 --count 5",
				"123456789012345678 --count 3 --oldest --undo"
			],
			defaultAliases: ["clear-cases", "clear-warns", "ci"],
			description: "Clear a user's infractions, or only their latest or oldest few.",
			flags: [
				{ keys: ["count", "c"], parseValue: true },
				{ keys: ["latest", "l"], parseValue: false },
				{ keys: ["oldest", "o"], parseValue: false },
				{ keys: ["undo-punishment", "undo"], parseValue: false }
			]
		});
	}

	public registerApplicationCommand(): RESTPostAPIApplicationCommandsJSONBody {
		return {
			name: this.name,
			type: ApplicationCommandType.ChatInput,
			contexts: [InteractionContextType.Guild],
			integration_types: [ApplicationIntegrationType.GuildInstall],
			default_member_permissions: PermissionFlagsBits.ManageGuild.toString(),
			description: this.description,
			options: [
				{
					name: "target",
					type: ApplicationCommandOptionType.User,
					description: "The user whose infractions to clear.",
					required: true
				},
				{
					name: "count",
					type: ApplicationCommandOptionType.Integer,
					description: "Only clear this many. Leave empty to clear all of them.",
					required: false,
					min_value: 1,
					max_value: MaximumCount
				},
				{
					name: "order",
					type: ApplicationCommandOptionType.String,
					description: "Which infractions a count clears. Defaults to the latest.",
					required: false,
					choices: [
						{ name: "Latest", value: "latest" },
						{ name: "Oldest", value: "oldest" }
					]
				},
				{
					name: "reason",
					type: ApplicationCommandOptionType.String,
					description: "The reason for clearing the infractions.",
					required: false,
					min_length: 1,
					max_length: MaximumReasonLength
				},
				{
					name: "undo-punishment",
					type: ApplicationCommandOptionType.Boolean,
					description:
						"Undo the latest active mute or ban among the cleared infractions.",
					required: false
				}
			]
		};
	}

	public async executeInteraction(
		interaction: ChatInputCommandInteraction<"guild">,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const target =
			interaction.options.getMember("target") ??
			interaction.options.getUser("target", true);

		const { response, pending } = await ClearInfractions._prepare({
			target,
			count: interaction.options.getInteger("count"),
			order: interaction.options.getString("order") === "oldest" ? "oldest" : "latest",
			undo: interaction.options.getBoolean("undo-punishment") ?? false,
			reason: interaction.options.getString("reason"),
			executor: interaction.member,
			config
		});

		if (!pending || response.status !== "ready") return response;

		await ClearInfractions._awaitAnswer(interaction.id, pending, async () => {
			// The command was deferred, so the prompt replaces that reply.
			await client.editInteractionReply(
				interaction,
				withButtons(response.body, interaction.id, target.id)
			);

			return body => client.editInteractionReply(interaction, body);
		});

		return null;
	}

	public async executeMessage(
		message: GuildMessage,
		args: Args,
		config: GuildConfig
	): Promise<ResponseRenderResult | null> {
		const executor = message.member!;
		const executorVariables = createExecutorMemberVariables(executor);

		if (args.finished)
			return config.render("clear_infractions.target_required", executorVariables);

		const target = await args.getMemberOrUser();
		if (!target)
			return config.render("clear_infractions.target_not_found", executorVariables);

		const rawCount = args.getOption("count", "c");
		const count = rawCount === null ? null : Number(rawCount);

		if (count !== null && (!Number.isInteger(count) || count < 1 || count > MaximumCount))
			return config.render("clear_infractions.count_invalid", executorVariables);

		const isLatest = args.hasFlag("latest", "l");
		const isOldest = args.hasFlag("oldest", "o");

		if (isLatest && isOldest)
			return config.render("clear_infractions.order_conflict", executorVariables);

		const { response, pending } = await ClearInfractions._prepare({
			target,
			count,
			order: isOldest ? "oldest" : "latest",
			undo: args.hasFlag("undo-punishment", "undo"),
			reason: args.restString(),
			executor,
			config
		});

		if (!pending || response.status !== "ready") return response;

		await ClearInfractions._awaitAnswer(message.id, pending, async () => {
			const sent = await client.createChannelMessage(message.channelId, {
				...withButtons(response.body, message.id, target.id),
				message_reference: { message_id: message.id, fail_if_not_exists: false }
			});

			return body => client.editChannelMessage(sent.channelId, sent.id, body);
		});

		return null;
	}

	/**
	 * Answers a press of the confirmation's Confirm or Cancel button.
	 *
	 * @param data The command that asked, the button, the target named in the button, the member
	 * who pressed it, and their guild's configuration.
	 * @returns What the confirmation shows now, or the refusal shown only to the member who pressed.
	 */
	public static async answer(data: {
		promptId: string;
		action: "confirm" | "cancel";
		targetId: string;
		member: Member;
		config: GuildConfig;
		acknowledge: () => Promise<unknown>;
	}): Promise<ResponseRenderResult> {
		const { promptId, action, member, config } = data;
		const pending = ClearInfractions._pending.get(promptId);

		if (!pending) {
			// After a restart, nothing remembers the prompt but its buttons.
			await data.acknowledge();

			const target = await client.fetchUser(data.targetId);

			return withoutButtons(
				config.render(
					"clear_infractions.expired",
					clearVariables({
						executor: member,
						target,
						count: null,
						order: "latest",
						undo: false,
						reason: null,
						clearCount: 0
					})
				)
			);
		}

		if (member.id !== pending.executor.id)
			return config.render(
				"clear_infractions.not_allowed",
				createExecutorMemberVariables(member)
			);

		// Claimed before anything else, so two presses can't both clear.
		ClearInfractions._pending.delete(promptId);
		await data.acknowledge();

		if (action === "cancel")
			return withoutButtons(
				config.render(
					"clear_infractions.cancelled",
					clearVariables({
						...pending,
						executor: member,
						clearCount: pending.promptedCount
					})
				)
			);

		return withoutButtons(
			await ClearInfractions._clear({ ...pending, executor: member, config })
		);
	}

	/**
	 * Checks a clear and builds its confirmation.
	 *
	 * @param request What to clear.
	 * @returns The confirmation and the clear it confirms, or why there is nothing to confirm.
	 */
	private static async _prepare(
		request: ClearRequest
	): Promise<{ response: ResponseRenderResult; pending: PendingClear | null }> {
		const { target, count, reason, executor, config } = request;
		const executorVariables = createExecutorMemberVariables(executor);

		if (reason && reason.length > MaximumReasonLength)
			return {
				response: config.render("clear_infractions.reason_too_long", executorVariables),
				pending: null
			};

		const total = await InfractionManager.countTargetInfractions(executor.guildId, target.id);

		if (!total)
			return {
				response: config.render("clear_infractions.none_found", {
					...executorVariables,
					...createTargetMemberVariables(target)
				}),
				pending: null
			};

		const promptedCount = count === null ? total : Math.min(count, total);

		return {
			response: config.render(
				"clear_infractions.confirm",
				clearVariables({ ...request, clearCount: promptedCount })
			),
			pending: {
				guildId: executor.guildId,
				executor,
				config,
				target,
				count,
				order: request.order,
				undo: request.undo,
				reason,
				promptedCount
			}
		};
	}

	/**
	 * Sends a confirmation and waits for its answer. After its lifetime, an unanswered prompt is
	 * edited to say it expired.
	 *
	 * @param promptId The ID of the command that asked, which names the clear.
	 * @param pending The clear it confirms.
	 * @param send Sends the prompt, and gives back how to edit it.
	 */
	private static async _awaitAnswer(
		promptId: string,
		pending: PendingClear,
		send: () => Promise<PromptEditor>
	): Promise<void> {
		// Remembered before sending, so a press that comes at once finds it.
		ClearInfractions._pending.set(promptId, pending);

		let edit: PromptEditor;

		try {
			edit = await send();
		} catch (error) {
			ClearInfractions._pending.delete(promptId);
			throw error;
		}

		setTimeout(() => {
			if (!ClearInfractions._pending.delete(promptId)) return;

			const response = pending.config.render(
				"clear_infractions.expired",
				clearVariables({ ...pending, clearCount: pending.promptedCount })
			);

			if (response.status !== "ready") return;

			// The prompt may have been deleted, which leaves nothing to update.
			void edit(withControlRows(response.body, [])).catch(() => null);
		}, PromptLifetime).unref();
	}

	/**
	 * Clears the infractions, undoing the latest active punishment among them when asked, then
	 * notifies the member and logs it in the background.
	 *
	 * @param data The confirmed clear, the moderator who confirmed it, and the configuration.
	 * @returns What the confirmation shows once the clear is done.
	 */
	private static async _clear(
		data: PendingClear & { executor: Member; config: GuildConfig }
	): Promise<ResponseRenderResult> {
		const { executor, target, config } = data;
		// Read again now, so the clear covers what the member has at this moment.
		const infractions = await InfractionManager.getTargetInfractions({
			guildId: data.guildId,
			targetId: target.id,
			order: data.order,
			limit: data.count
		});
		const punishmentUndone = data.undo
			? await ClearInfractions._undoLatestPunishment(
					infractions,
					executor,
					data.reason,
					config
				)
			: false;
		const cleared = await InfractionManager.deleteGuildInfractions(
			data.guildId,
			infractions.map(infraction => infraction.id)
		);
		// Newest first, whichever end was cleared.
		const newestFirst = cleared.sort(compareNewestFirst);

		if (newestFirst.length)
			AuditLog.record({
				guildId: data.guildId,
				action: "infractions_cleared",
				actor: byModerator(executor.id),
				targetId: target.id,
				reason: data.reason,
				count: newestFirst.length,
				note: punishmentUndone ? "The latest punishment was lifted" : null
			});
		const executors = await resolveInfractionListExecutors(data.guildId, [
			...new Set(newestFirst.map(infraction => infraction.executor_id))
		]);
		const variables = {
			...clearVariables({ ...data, clearCount: newestFirst.length }),
			clear_punishment_undone: punishmentUndone,
			cleared_infractions: newestFirst.map(infraction =>
				createClearedEntry(infraction, executors.get(infraction.executor_id)!)
			)
		};

		if (newestFirst.length)
			InfractionActions.runInBackground(data.guildId, target.id, async () => {
				await InfractionActions.sendManagementNotification({
					key: "clear_infractions.user_notify",
					config,
					targetId: target.id,
					notification: InfractionManagementNotification.Deletion,
					variables
				});
				await sendLog({
					config,
					category: "infractions",
					key: "logging.clear_infractions",
					variables,
					files: ClearInfractions._renderFile(config, target.id, variables)
				});
			});

		return config.render("clear_infractions.done", variables);
	}

	/**
	 * Renders the log's list of cleared infractions, which servers can edit or turn off.
	 *
	 * @returns The file to attach, or none.
	 */
	private static _renderFile(
		config: GuildConfig,
		targetId: string,
		variables: ResponseRenderVariables<"logging.clear_infractions_file">
	): RawFile[] {
		const file = config.renderText("logging.clear_infractions_file", variables);

		if (file.status === "invalid")
			BotErrorManager.record({
				code: "invalid_response",
				guildId: config.id,
				responseKey: "logging.clear_infractions_file",
				operation: "Render the file of a server log."
			});

		if (file.status !== "ready") return [];

		return [
			{
				name: `cleared-infractions-${targetId}.txt`,
				data: Buffer.from(file.text, "utf8"),
				contentType: "text/plain; charset=utf-8"
			}
		];
	}

	/**
	 * Undoes the newest mute or ban among the infractions being cleared. One that was replaced
	 * or has ended doesn't stop the clear.
	 *
	 * @returns Whether a punishment was undone.
	 */
	private static async _undoLatestPunishment(
		infractions: readonly Infraction[],
		executor: Member,
		reason: string | null,
		config: GuildConfig
	): Promise<boolean> {
		const latest = [...infractions]
			.sort(compareNewestFirst)
			.find(
				infraction =>
					infraction.action === InfractionAction.Mute ||
					infraction.action === InfractionAction.Ban
			);

		if (!latest) return false;

		try {
			return (
				(await undoInfractionPunishment(latest, executor, reason, config)) === "undone"
			);
		} catch (error) {
			captureError(error, "Could not undo a punishment while clearing infractions.", {
				guildId: executor.guildId,
				targetId: latest.target_id,
				infractionId: latest.id
			});

			return false;
		}
	}
}

/**
 * Builds the variables every clear response shares.
 */
function clearVariables(data: {
	executor: Member;
	target: Member | User;
	count: number | null;
	order: ClearOrder;
	undo: boolean;
	reason: string | null;
	clearCount: number;
}): ResponseRenderVariables<"clear_infractions.confirm"> {
	return {
		...createExecutorMemberVariables(data.executor),
		...createTargetMemberVariables(data.target),
		clear_reason: data.reason,
		clear_count: data.clearCount,
		clear_requested_count: data.count,
		clear_order: data.order,
		clear_undoes_punishment: data.undo,
		clear_punishment_undone: false
	};
}

/**
 * Orders infractions newest first.
 */
function compareNewestFirst(first: Infraction, second: Infraction): number {
	return (
		new Date(second.created_at).getTime() - new Date(first.created_at).getTime() ||
		second.id - first.id
	);
}

/**
 * Adds the confirmation's buttons. A classic message's own buttons are replaced, so only these can
 * confirm the clear.
 */
function withButtons(body: ResponseBody, promptId: string, targetId: string): ResponseBody {
	return withControlRows(body, [
		{
			type: ComponentType.ActionRow,
			components: [
				{
					type: ComponentType.Button,
					style: ButtonStyle.Danger,
					label: "Confirm",
					custom_id: `ci:confirm:${promptId}:${targetId}`
				},
				{
					type: ComponentType.Button,
					style: ButtonStyle.Secondary,
					label: "Cancel",
					custom_id: `ci:cancel:${promptId}:${targetId}`
				}
			]
		}
	]);
}

/**
 * Removes a response's buttons, so an answered or expired confirmation can't be pressed again.
 */
function withoutButtons(response: ResponseRenderResult): ResponseRenderResult {
	if (response.status !== "ready") return response;

	return { ...response, body: withControlRows(response.body, []) };
}

/**
 * Describes one cleared infraction as a `list-infractions` entry does, with readable dates for
 * text, where Discord's timestamps don't show.
 */
function createClearedEntry(
	infraction: Infraction,
	executor: Member | User
): ResponseRenderVariables<"logging.clear_infractions">["cleared_infractions"][number] {
	const entry = createInfractionListEntry(infraction, executor);

	return {
		...createExecutorMemberVariables(executor),
		id: entry.id,
		audit_log_id: entry.audit_log_id,
		action: entry.action,
		flag: entry.flag,
		source: entry.source,
		reason: entry.reason,
		created_at: entry.created_at,
		created_timestamp: entry.created_timestamp,
		created_date: formatUtcDate(new Date(entry.created_at)),
		expires_at: entry.expires_at,
		expires_timestamp: entry.expires_timestamp,
		expires_date: entry.expires_at ? formatUtcDate(new Date(entry.expires_at)) : null,
		is_permanent: entry.is_permanent,
		duration_ms: entry.duration_ms,
		duration: entry.duration_ms === null ? null : ms(entry.duration_ms, { long: true }),
		is_quick: entry.is_quick,
		is_native: entry.is_native,
		is_automatic: entry.is_automatic
	};
}
