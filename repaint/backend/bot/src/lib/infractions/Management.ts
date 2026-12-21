import { Snowflake, ButtonStyle, ComponentType } from "@discordjs/core";
import { DB, InfractionFlag, Infraction, InfractionAction } from "@repaint/database";
import {
	ResponseBody,
	ResponseRenderResult,
	createExecutorMemberVariables,
	createTargetMemberVariables,
	InfractionListEntryVariables,
	withControlRows,
	createInfractionVariables,
	GuildResponseKey,
	ResponseRenderVariables
} from "@repaint/responses";
import { SelectQueryBuilder } from "kysely";
import { Member, User, Message } from "@repaint/discord-core";
import {
	InfractionSource,
	InfractionListData,
	InfractionPaginationData,
	InfractionManagementNotificationData,
	InfractionNotificationDeliveryData
} from "@lib/infractions/Infractions.js";
import {
	truncate,
	captureError,
	isDiscordNotFoundError,
	isNoMutualServerError
} from "@lib/Utils.js";
import { client, database } from "@root/Runtime.js";
import { sendLog } from "@lib/Logging.js";
import { EvidenceManager, logLinks } from "@lib/infractions/Evidence.js";
import { sendActionMessage, applyRoleAction } from "@lib/Actions.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { GuildConfig } from "@config/GuildConfig.js";

/**
 * Renders one infraction list page and attaches trusted pagination controls.
 * Access to other users is checked again for every page, including pagination.
 *
 * @remarks Configured response components are intentionally replaced. This keeps the message
 * body customizable without allowing an override to break or impersonate pagination controls.
 * @param data - The search filters, controller, page, and rendering configuration.
 * @returns The rendered list page or empty-state response.
 */
export async function renderInfractionList(
	data: InfractionListData
): Promise<ResponseRenderResult> {
	const { guildId, controller, action, source, moderatorId, config } = data;
	const canInspect =
		(await config.canExecuteApplicationCommand(controller, "inspect-infraction")) ||
		(config.isCommandEnabled("View Infractions") &&
			(await config.canExecuteApplicationCommand(controller, "View Infractions")));
	const target = canInspect ? data.target : controller.user;

	const executorVariables = createExecutorMemberVariables(controller);
	const infractionsPerPage = config.data.infractions.list_page_size;
	let countQuery = database
		.selectFrom("Infraction")
		.select(expression => expression.fn.countAll<number>().as("count"))
		.where("guild_id", "=", guildId)
		.where("target_id", "=", target.id);

	if (action) countQuery = countQuery.where("action", "=", action);
	if (moderatorId) countQuery = countQuery.where("executor_id", "=", moderatorId);

	countQuery = applySourceFilter(countQuery, source);

	const totalResults = Number((await countQuery.executeTakeFirstOrThrow()).count);
	const totalPages = Math.max(Math.ceil(totalResults / infractionsPerPage), 1);
	const requestedPage = Number.isSafeInteger(data.page) ? data.page : 1;
	const page = Math.min(Math.max(requestedPage, 1), totalPages);

	const resolvedTarget = await client.fetchGuildMember(guildId, target.id).catch(() => target);

	const listVariables = {
		...executorVariables,
		executor_is_moderator: canInspect,
		infraction_list_page: page,
		infraction_list_total_pages: totalPages,
		infraction_list_total_results: totalResults,
		infraction_list_is_first_page: page === 1,
		infraction_list_is_last_page: page === totalPages,
		infraction_list_action_filter: action,
		infraction_list_source_filter: source,
		infraction_list_moderator_filter: moderatorId,
		infraction_list_entries: []
	};

	if (totalResults === 0)
		return config.render("list_infractions.empty", {
			...createTargetMemberVariables(resolvedTarget),
			...listVariables
		});

	let resultQuery = database
		.selectFrom("Infraction")
		.selectAll()
		.where("guild_id", "=", guildId)
		.where("target_id", "=", target.id)
		.orderBy("created_at", "desc")
		.orderBy("id", "desc")
		.offset((page - 1) * infractionsPerPage)
		.limit(infractionsPerPage);

	if (action) resultQuery = resultQuery.where("action", "=", action);
	if (moderatorId) resultQuery = resultQuery.where("executor_id", "=", moderatorId);

	resultQuery = applySourceFilter(resultQuery, source);

	const infractions = await resultQuery.execute();
	const executorIds = [...new Set(infractions.map(infraction => infraction.executor_id))];
	const executors = await resolveInfractionListExecutors(guildId, executorIds);

	const entries = infractions.map(infraction =>
		createInfractionListEntry(infraction, executors.get(infraction.executor_id)!)
	);

	const response = config.render("list_infractions.result", {
		...createTargetMemberVariables(resolvedTarget),
		...listVariables,
		infraction_list_entries: entries
	});

	return attachPagination(response, {
		controllerId: controller.id,
		targetId: target.id,
		action,
		source,
		moderatorId,
		page,
		totalPages
	});
}

/**
 * Formats one infraction for compact list presentation.
 *
 * @param infraction The infraction to format.
 * @param executor The resolved user or member who issued the infraction.
 * @returns The bounded title and field value.
 */
export function createInfractionListEntry(
	infraction: Infraction,
	executor: Member | User
): InfractionListEntryVariables {
	const createdAt = new Date(infraction.created_at);
	const createdTimestamp = Math.floor(createdAt.getTime() / 1_000);
	const expiresAt = infraction.expires_at ? new Date(infraction.expires_at) : null;
	const expiresTimestamp = expiresAt ? Math.floor(expiresAt.getTime() / 1_000) : null;
	const source = infraction.flag ?? InfractionSource.Manual;
	const reason = truncate(infraction.reason ?? "No reason provided.", 256);
	const executorVariables = createExecutorMemberVariables(executor);

	return {
		...executorVariables,
		title: `${infraction.action} #${infraction.id}, by @${executorVariables.executor_username} (${executorVariables.executor_id})`,
		value: `${reason} - <t:${createdTimestamp}>`,
		id: infraction.id,
		audit_log_id: infraction.audit_log_id,
		log_url: infraction.log_message_url,
		log_urls: logLinks(infraction),
		action: infraction.action,
		flag: infraction.flag,
		source,
		reason: infraction.reason,
		reason_truncated: infraction.reason ? truncate(infraction.reason, 256) : null,
		created_at: createdAt.toISOString(),
		created_timestamp: createdTimestamp,
		expires_at: expiresAt?.toISOString() ?? null,
		expires_timestamp: expiresTimestamp,
		expires_in: expiresTimestamp ? `<t:${expiresTimestamp}:R>` : null,
		is_permanent: expiresAt === null,
		duration_ms: expiresAt ? expiresAt.getTime() - createdAt.getTime() : null,
		is_quick: infraction.flag === InfractionFlag.Quick,
		is_native: infraction.flag === InfractionFlag.Native,
		is_automatic: infraction.flag === InfractionFlag.Automatic
	};
}

/**
 * Resolves unique infraction executors through Client's cache-first methods.
 *
 * @param guildId The guild whose members should be resolved.
 * @param executorIds The unique executor IDs on the current page.
 * @returns Resolved members with user fallbacks, keyed by executor ID.
 */
export async function resolveInfractionListExecutors(
	guildId: Snowflake,
	executorIds: readonly Snowflake[]
): Promise<ReadonlyMap<Snowflake, Member | User>> {
	const entries = await Promise.all(
		executorIds.map(async executorId => {
			const executor = await client
				.fetchGuildMember(guildId, executorId)
				.catch(() => client.fetchUser(executorId));

			return [executorId, executor] as const;
		})
	);

	return new Map(entries);
}

/**
 * Applies an optional source filter to an infraction query.
 *
 * @param query The query to filter.
 * @param source The requested infraction source.
 * @returns The filtered query.
 */
function applySourceFilter<Output>(
	query: SelectQueryBuilder<DB, "Infraction", Output>,
	source: InfractionSource | null
): SelectQueryBuilder<DB, "Infraction", Output> {
	switch (source) {
		case InfractionSource.Manual:
			return query.where("flag", "is", null);

		case InfractionSource.Automatic:
			return query.where("flag", "=", InfractionFlag.Automatic);

		case InfractionSource.Native:
			return query.where("flag", "=", InfractionFlag.Native);

		case InfractionSource.Quick:
			return query.where("flag", "=", InfractionFlag.Quick);

		default:
			return query;
	}
}

/**
 * Adds the trusted infraction pagination row to the rendered list.
 *
 * @param response The configurable response body.
 * @param data The current pagination state.
 * @returns The response with built-in navigation controls.
 */
function attachPagination(
	response: ResponseRenderResult,
	data: InfractionPaginationData
): ResponseRenderResult {
	if (response.status !== "ready") return response;

	const { page, totalPages } = data;
	const components: NonNullable<ResponseBody["components"]> =
		totalPages === 1
			? []
			: [
					{
						type: ComponentType.ActionRow,
						components: [
							{
								type: ComponentType.Button,
								style: ButtonStyle.Primary,
								label: "«",
								custom_id: createPaginationCustomId("f", data),
								disabled: page === 1
							},
							{
								type: ComponentType.Button,
								style: ButtonStyle.Primary,
								label: "←",
								custom_id: createPaginationCustomId("p", data),
								disabled: page === 1
							},
							{
								type: ComponentType.Button,
								style: ButtonStyle.Secondary,
								label: `${page} / ${totalPages}`,
								custom_id: "il:page",
								disabled: true
							},
							{
								type: ComponentType.Button,
								style: ButtonStyle.Primary,
								label: "→",
								custom_id: createPaginationCustomId("n", data),
								disabled: page === totalPages
							},
							{
								type: ComponentType.Button,
								style: ButtonStyle.Primary,
								label: "»",
								custom_id: createPaginationCustomId("l", data),
								disabled: page === totalPages
							}
						]
					}
				];

	return { ...response, body: withControlRows(response.body, components) };
}

/**
 * Encodes one stateless infraction pagination control ID.
 *
 * @param direction The abbreviated navigation direction.
 * @param data The current list filters and ownership state.
 * @returns The compact component custom ID.
 */
function createPaginationCustomId(
	direction: "f" | "p" | "n" | "l",
	data: InfractionPaginationData
): string {
	return [
		"il",
		direction,
		data.controllerId,
		data.targetId,
		data.moderatorId ?? "*",
		data.action ?? "*",
		data.source ?? "*",
		data.page
	].join(":");
}

type InfractionCustomAction =
	GuildConfig["data"]["infractions"]["actions"][Infraction["action"]][number];

export class InfractionActions {
	/**
	 * Serializes custom actions for each member to preserve configured role changes.
	 */
	private static readonly _customActions = new Map<string, Promise<void>>();

	/**
	 * Each target's notifications and logs still being sent, keyed by guild and target.
	 */
	private static readonly _background = new Map<string, Promise<void>>();

	/**
	 * Sends a target's infraction notifications and logs without holding up what comes next.
	 * They run after any still being sent to the same target, so they arrive in order.
	 *
	 * @param guildId The guild the infraction belongs to.
	 * @param targetId The punished user.
	 * @param work The notification and log to send.
	 */
	public static runInBackground(
		guildId: string,
		targetId: string,
		work: () => Promise<unknown>
	): void {
		const key = `${guildId}:${targetId}`;
		const queued = (this._background.get(key) ?? Promise.resolve())
			.then(work)
			.then(
				() => undefined,
				error => {
					captureError(error, "Send an infraction notification or log.", {
						guildId,
						targetId
					});
				}
			)
			.finally(() => {
				if (this._background.get(key) === queued) this._background.delete(key);
			});

		this._background.set(key, queued);
	}

	/**
	 * Waits until a target's background notifications and logs are sent. A kick or ban waits for
	 * this first, since Repaint can't message someone who no longer shares a server with it.
	 *
	 * @param guildId The guild the infraction belongs to.
	 * @param targetId The punished user.
	 */
	public static waitForBackground(guildId: string, targetId: string): Promise<void> {
		return this._background.get(`${guildId}:${targetId}`) ?? Promise.resolve();
	}

	/**
	 * Runs configured side effects after a successful non-automod punishment.
	 * Failures are logged individually and never roll back the successful infraction.
	 *
	 * @param data The stored infraction and its resolved participants.
	 */
	public static async runCustomActions(data: {
		infraction: Infraction;
		config: GuildConfig;
		target: Member | User;
		executor: Member | User;
	}): Promise<void> {
		const actions = data.config.data.infractions.actions[data.infraction.action];
		if (!actions.length) return;

		const key = `${data.infraction.guild_id}:${data.infraction.target_id}`;

		const pending = (this._customActions.get(key) ?? Promise.resolve())
			.then(() => this._runCustomActions({ ...data, actions }))
			.catch(error => {
				captureError(error, "Additional infraction actions failed.", {
					guildId: data.infraction.guild_id,
					targetId: data.infraction.target_id
				});
			});

		this._customActions.set(key, pending);

		try {
			await pending;
		} finally {
			if (this._customActions.get(key) === pending) this._customActions.delete(key);
		}
	}

	/**
	 * Runs a member's queued actions in order, isolating failures to the action that failed.
	 */
	private static async _runCustomActions(data: {
		infraction: Infraction;
		config: GuildConfig;
		target: Member | User;
		executor: Member | User;
		actions: readonly InfractionCustomAction[];
	}): Promise<void> {
		const { actions } = data;

		const variables = {
			...createExecutorMemberVariables(data.executor),
			...createTargetMemberVariables(data.target),
			...createInfractionVariables(data.infraction)
		};

		for (const [index, action] of actions.entries()) {
			try {
				if (action.type === "CreateMessage") {
					await this._sendCustomMessage({ ...data, action, index, variables });
					continue;
				}

				await this._applyCustomRoles({ infraction: data.infraction, action });
			} catch (error) {
				captureError(error, "Could not execute an additional infraction action.", {
					guildId: data.infraction.guild_id,
					targetId: data.infraction.target_id,
					action: action.type
				});
			}
		}
	}

	/**
	 * Renders an additional message and verifies its destination before sending it.
	 */
	private static async _sendCustomMessage(data: {
		infraction: Infraction;
		config: GuildConfig;
		action: Extract<InfractionCustomAction, { type: "CreateMessage" }>;
		index: number;
		variables: ReturnType<typeof createExecutorMemberVariables> &
			ReturnType<typeof createTargetMemberVariables> &
			ReturnType<typeof createInfractionVariables>;
	}): Promise<void> {
		const { action, index } = data;
		const response = data.config.renderInfractionActionMessage({
			key: `${data.infraction.action}:${index}`,
			variables: data.variables
		});
		if (response?.status === "invalid")
			BotErrorManager.record({
				code: "invalid_response",
				guildId: data.infraction.guild_id,
				targetId: data.infraction.target_id,
				operation: "Render an additional infraction action message."
			});
		if (response?.status !== "ready") return;

		await sendActionMessage({
			guildId: data.infraction.guild_id,
			body: response.body,
			channelId: action.channel_id,
			referenceId: action.reference_id,
			deleteAfterMs: action.delete_after_ms,
			variables: data.variables
		});
	}

	/**
	 * Applies role changes without overwriting managed roles or roles above the bot.
	 * Targets who have left the guild are skipped.
	 *
	 * @param data The successful infraction and role action.
	 */
	private static async _applyCustomRoles(data: {
		infraction: Infraction;
		action: {
			readonly type: "AddRoles" | "RemoveRoles" | "SetRoles";
			readonly roles: readonly string[];
		};
	}): Promise<void> {
		if (
			data.infraction.action === InfractionAction.Kick ||
			data.infraction.action === InfractionAction.Ban ||
			data.infraction.action === InfractionAction.Unban
		)
			return;

		const { guild_id: guildId, target_id: targetId } = data.infraction;

		const target = await client
			.fetchGuildMember(guildId, targetId, { force: true })
			.catch(error => {
				if (isDiscordNotFoundError(error)) return null;

				throw error;
			});

		if (!target) return;

		await applyRoleAction({
			guildId,
			member: target,
			type: data.action.type,
			roles: data.action.roles,
			reason: `Custom action for infraction ${data.infraction.id}`
		});
	}

	/**
	 * Sends a notification to a user about an infraction.
	 *
	 * @param key The response key to render.
	 * @param config The guild configuration.
	 * @param infraction The infraction that triggered the notification.
	 * @param variables The variables passed to the response renderer.
	 * @param notifyTarget Whether to notify, overriding the guild setting; null follows the setting.
	 * @returns The sent message, or null if the notification could not be sent.
	 */
	public static async sendNotification<Key extends GuildResponseKey>(
		key: Key,
		config: GuildConfig,
		infraction: Pick<Infraction, "action" | "target_id">,
		variables: ResponseRenderVariables<Key>,
		notifyTarget: boolean | null = null
	): Promise<Message | null> {
		const shouldNotify = notifyTarget ?? config.shouldNotifyTarget(infraction.action);
		if (!shouldNotify) return null;

		return this._sendNotification({
			key,
			config,
			targetId: infraction.target_id,
			variables
		});
	}

	/**
	 * Sends a notification for an infraction-management action when enabled.
	 *
	 * @param data The response, recipient, action, and render data.
	 * @returns The sent message, or null if the notification could not be sent.
	 */
	public static async sendManagementNotification<Key extends GuildResponseKey>(
		data: InfractionManagementNotificationData<Key>
	): Promise<Message | null> {
		if (!data.config.shouldNotifyInfractionManagement(data.notification)) return null;

		return this._sendNotification(data);
	}

	/**
	 * Renders and delivers an infraction notification.
	 *
	 * @param data The response key, configuration, recipient, and render variables.
	 * @returns The sent message, or null if the notification could not be sent.
	 */
	private static async _sendNotification<Key extends GuildResponseKey>(
		data: InfractionNotificationDeliveryData<Key>
	): Promise<Message | null> {
		const { key, config, targetId, variables } = data;

		const response = config.render(key, variables);

		if (response.status === "invalid") {
			BotErrorManager.record({
				code: "invalid_response",
				guildId: config.id,
				targetId,
				operation: "Render an infraction notification.",
				responseKey: key
			});
			return null;
		}

		return response.status === "ready"
			? client.createDMMessage(targetId, response.body).catch(error => {
					// Expected for someone who shares no server with Repaint, as one who just left.
					if (!isNoMutualServerError(error))
						captureError(error, "Send an infraction notification.", {
							guildId: config.id,
							targetId,
							responseKey: key
						});

					return null;
				})
			: null;
	}

	/**
	 * Sends an infraction log to its channels. An infraction's own log is remembered on it, so
	 * evidence added later can be shown in it.
	 *
	 * @param key The log response key.
	 * @param config The guild configuration.
	 * @param variables The variables passed to the response renderer.
	 * @returns The sent log messages, one for each channel it reached.
	 */
	public static async logInfraction<Key extends GuildResponseKey>(
		key: Key,
		config: GuildConfig,
		variables: ResponseRenderVariables<Key>
	): Promise<Message[]> {
		const messages = await sendLog({ config, category: "infractions", key, variables });
		const infractionId = "infraction_id" in variables ? variables.infraction_id : undefined;

		await EvidenceManager.rememberLog(key, infractionId, messages, config.id);
		return messages;
	}
}
