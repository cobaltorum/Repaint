import { AutomodError } from "@repaint/automod-rs";
import { AutomodNameRule, NativeAutomodRule } from "@repaint/config";
import { AutoModerationActionExecution, GuildMessage, Member, User } from "@repaint/discord-core";
import { AuditActorType, InfractionAction } from "@repaint/database";
import {
	AutomodMessageRenderVariables,
	createAutomodVariables,
	createTargetMemberVariables
} from "@repaint/responses";
import { parseDuration } from "@repaint/utils";
import { NativeAutomodRuleSummary } from "@repaint/dashboard-contracts";
import { captureError, isDiscordNotFoundError, parseDiscordWebhookURL } from "@lib/Utils.js";
import { sendActionMessage, applyRoleAction, replaceName } from "@lib/Actions.js";
import { log, client } from "@root/Runtime.js";
import { AuditLog } from "@lib/AuditLog.js";
import { BotErrorManager } from "@lib/BotErrors.js";
import { AutomaticInfractions } from "@lib/infractions/Automatic.js";
import { AutomodRuleMatch, ConfiguredAutomodAction } from "@config/GuildAutomod.js";
import { GuildConfig } from "@config/GuildConfig.js";
import Nickname from "@root/commands/Nickname.js";
import { MessageDeletions } from "@lib/MessageDeletions.js";
import { DeepReadonly } from "@config/ConfigManager.js";
import { DashboardContext } from "@lib/Dashboard.js";

/**
 * The outcome of processing one message through automod.
 */
export interface AutomodResult {
	/**
	 * Every rule that executed.
	 */
	readonly matches: readonly AutomodRuleMatch[];

	/**
	 * Whether an action deleted the source message.
	 */
	readonly deleted: boolean;

	/**
	 * Whether the message must not continue into passive or command processing.
	 */
	readonly blocked: boolean;
}

export class AutomodManager {
	/**
	 * Bounded per-rule/member cooldowns for native follow-up actions.
	 */
	private static readonly _nativeCooldowns = new Map<string, number>();

	/**
	 * The earliest time at which another engine failure should be logged.
	 */
	private static _nextFailureLog = 0;

	/**
	 * Throttles operational safety reports independently for each guild.
	 */
	private static readonly _nextSafetyLog = new Map<string, number>();

	/**
	 * Processes one guild message through its compiled automod configuration.
	 *
	 * @param message The message to inspect.
	 * @param config The message guild's configuration.
	 * @param isEdit Whether to inspect content without updating spam windows.
	 * @returns The rules that ran and whether the message was deleted.
	 */
	public static async process(
		message: GuildMessage,
		config: GuildConfig,
		isEdit = false
	): Promise<AutomodResult> {
		if (message.author.bot) return { matches: [], deleted: false, blocked: false };

		let matches: readonly AutomodRuleMatch[];

		try {
			const inspection = await config.automod.inspect(message, isEdit);

			matches = inspection.matches;
			for (const ruleId of inspection.limitedRuleIds) {
				this._recordSafetyFailure({ message, ruleId, code: "automod_work_limit" });
			}
		} catch (error) {
			if (error instanceof AutomodError && error.code !== "failed") {
				this._recordSafetyFailure({
					message,
					code:
						error.code === "invalid"
							? "automod_configuration"
							: "automod_capacity"
				});
				return { matches: [], deleted: false, blocked: false };
			}

			if (Date.now() >= this._nextFailureLog) {
				this._nextFailureLog = Date.now() + 30_000;
				log.error(
					{ component: "automod", err: error },
					"Automod could not inspect a message, so it was let through."
				);
			}

			return { matches: [], deleted: false, blocked: false };
		}

		if (!matches.length) return { matches, deleted: false, blocked: false };

		let deleted = false;
		let blocked = false;
		let member = message.member;
		// Whether the author's member has been looked up, so one who left is only looked up once.
		let hasLookedUpMember = member !== null;

		for (const match of matches) {
			for (const action of match.actions) {
				const removesMember =
					action.type === "CreateInfractions" &&
					(action.kick !== null || action.ban !== null);

				if (action.type === "Delete" || removesMember) blocked = true;

				try {
					if (AutomodManager._needsMember(action) && !hasLookedUpMember) {
						member = await fetchMemberIfPresent(
							message.guildId,
							message.author.id
						);
						hasLookedUpMember = true;
					}

					const outcome = await this._execute({
						action,
						config,
						member,
						user: message.author,
						deleted,
						context: {
							guildId: message.guildId,
							channelId: message.channelId,
							messageId: message.id,
							ruleId: match.ruleId,
							ruleName: match.ruleName,
							variables: () => this._createVariables(match, member)
						}
					});

					deleted = outcome.deleted || deleted;
					member = outcome.member;
				} catch (error) {
					captureError(error, "Could not execute an automod action.", {
						guildId: message.guildId,
						channelId: message.channelId,
						targetId: message.author.id,
						ruleId: match.ruleId,
						action: action.type
					});
				}
			}
		}

		return { matches, deleted, blocked };
	}

	/**
	 * Runs mapped actions after Discord executes the selected native rule action.
	 * The selected action prevents a block, alert, and timeout from issuing three punishments.
	 * No message is fetched or manufactured when Discord prevents it from being sent.
	 *
	 * @param execution The normalized native gateway event.
	 * @param config The guild's current action mappings and reusable messages.
	 */
	public static async processNative(
		execution: AutoModerationActionExecution,
		config: GuildConfig
	): Promise<void> {
		if (!config.data.automod.enabled) return;
		const rule = config.data.automod.native_rules.find(
			rule => rule.rule_id === execution.ruleId
		);
		if (!rule?.enabled || rule.execution_action !== execution.action.type) return;

		const key = `${execution.guildId}:${rule.rule_id}:${execution.userId}`;
		const now = Date.now();
		if (now < (this._nativeCooldowns.get(key) ?? 0)) return;

		if (rule.cooldown_ms > 0) {
			this._nativeCooldowns.delete(key);
			this._nativeCooldowns.set(key, now + rule.cooldown_ms);

			if (this._nativeCooldowns.size > 10_000)
				this._nativeCooldowns.delete(this._nativeCooldowns.keys().next().value!);
		}

		// The author may have left, or been removed, before the event arrives. Actions that don't need
		// them in the server, and bans, still run.
		let member = await fetchMemberIfPresent(execution.guildId, execution.userId);
		const user = member?.user ?? (await client.fetchUser(execution.userId));
		if (user.bot) return;

		const context: AutomodExecutionContext = {
			guildId: execution.guildId,
			channelId: execution.channelId,
			messageId: execution.messageId,
			ruleId: rule.rule_id,
			ruleName: rule.name,
			variables: () => this._nativeVariables({ execution, rule, target: member ?? user })
		};

		for (const action of rule.actions) {
			try {
				const outcome = await this._execute({
					action,
					context,
					config,
					member,
					user,
					deleted: false
				});

				member = outcome.member ?? member;
			} catch (error) {
				captureError(error, "Could not execute a native automod follow-up action.", {
					guildId: execution.guildId,
					channelId: execution.channelId ?? undefined,
					targetId: execution.userId,
					ruleId: rule.rule_id,
					action: action.type
				});
			}
		}
	}

	/**
	 * Runs a name rule's actions after it matched a member's name.
	 *
	 * @param data The member, the matching rule, the name it matched, what matched, and the guild
	 * configuration.
	 * @returns The member after the actions, or null when an action removed them from the server.
	 */
	public static async processName(data: {
		member: Member;
		rule: DeepReadonly<AutomodNameRule>;
		name: string;
		matches: readonly { type: string; value: string }[];
		config: GuildConfig;
	}): Promise<Member | null> {
		const { rule, name, matches, config } = data;
		let member: Member | null = data.member;
		const user = data.member.user;

		const context: AutomodExecutionContext = {
			guildId: data.member.guildId,
			channelId: null,
			messageId: null,
			ruleId: rule.id,
			ruleName: rule.name,
			variables: () =>
				this._nameVariables({ rule, name, matches, target: member ?? data.member })
		};

		for (const action of rule.actions) {
			const removesMember =
				action.type === "CreateInfractions" &&
				(action.kick !== null || action.ban !== null);

			try {
				const outcome = await this._execute({
					action,
					context,
					config,
					member,
					user,
					deleted: false
				});

				member = removesMember ? null : outcome.member;
			} catch (error) {
				captureError(error, "Could not execute a name rule action.", {
					guildId: context.guildId,
					targetId: user.id,
					ruleId: rule.id,
					action: action.type
				});
			}
		}

		return member;
	}

	/**
	 * Supplies the automod response contract for name rules, with message fields empty.
	 *
	 * @param data The matching rule, the name it matched, what matched, and the member.
	 * @returns Variables usable by the automod message editor.
	 */
	private static _nameVariables(data: {
		rule: Pick<AutomodNameRule, "id" | "name">;
		name: string;
		matches: readonly { type: string; value: string }[];
		target: Member;
	}): AutomodMessageRenderVariables {
		const { rule, name, matches, target } = data;
		const summary = matches.map(match => `${match.type}: ${match.value}`).join("\n");

		return {
			...createTargetMemberVariables(target),
			automod_rule_id: rule.id,
			automod_rule_name: rule.name,
			automod_trigger_types: matches.map(match => match.type).join(", "),
			automod_matches: summary.length > 1_000 ? `${summary.slice(0, 999)}…` : summary,
			automod_native_trigger_type: null,
			automod_native_alert_message_id: null,
			automod_native_action: null,
			automod_matched_keyword: null,
			automod_matched_content: null,
			automod_name: name,
			message_id: null,
			message_channel_id: null,
			message_content: "",
			message_url: null,
			message_attachment_count: null,
			message_mention_count: null
		};
	}

	/**
	 * Supplies the same response contract for native rules, with absent message fields null.
	 *
	 * @param data The Discord event, selected mapping, and the author as a member, or as a user
	 * when they've left.
	 * @returns Variables usable by the existing automod message editor.
	 */
	private static _nativeVariables(data: {
		execution: AutoModerationActionExecution;
		rule: Pick<NativeAutomodRule, "rule_id" | "name">;
		target: Member | User;
	}): AutomodMessageRenderVariables {
		const { execution, rule, target } = data;
		return {
			...createTargetMemberVariables(target),
			automod_rule_id: rule.rule_id,
			automod_rule_name: rule.name,
			automod_trigger_types: "Native",
			automod_matches: (execution.matchedContent ?? execution.matchedKeyword ?? "").slice(
				0,
				1_000
			),
			automod_native_trigger_type: execution.ruleTriggerType,
			automod_native_alert_message_id: execution.alertSystemMessageId,
			automod_native_action: execution.action.type,
			automod_matched_keyword: execution.matchedKeyword,
			automod_matched_content: execution.matchedContent,
			automod_name: null,
			message_id: execution.messageId,
			message_channel_id: execution.channelId,
			message_content: execution.content.slice(0, 1_000),
			message_url:
				execution.messageId && execution.channelId
					? `https://discord.com/channels/${execution.guildId}/${execution.channelId}/${execution.messageId}`
					: null,
			message_attachment_count: null,
			message_mention_count: null
		};
	}

	/**
	 * Records a bounded operational failure without flooding the console or error store.
	 *
	 * @param data The message, affected rule, and known safety failure.
	 */
	private static _recordSafetyFailure(data: {
		message: GuildMessage;
		ruleId?: string;
		code: "automod_work_limit" | "automod_configuration" | "automod_capacity";
	}): void {
		const { message, ruleId, code } = data;
		const key = `${message.guildId}:${code}:${ruleId ?? ""}`;
		const now = Date.now();
		if (now < (this._nextSafetyLog.get(key) ?? 0)) return;

		this._nextSafetyLog.delete(key);
		this._nextSafetyLog.set(key, now + 30_000);
		if (this._nextSafetyLog.size > 1_000) {
			this._nextSafetyLog.delete(this._nextSafetyLog.keys().next().value!);
		}

		BotErrorManager.record({
			code,
			guildId: message.guildId,
			channelId: message.channelId,
			ruleId,
			operation: "Inspect a message against automod."
		});
	}

	/**
	 * Executes one configured action.
	 *
	 * @param data The matched action and its execution context.
	 * @returns Whether the source message has been deleted, and the member after the action.
	 */
	private static async _execute(
		data: AutomodActionExecutionData
	): Promise<AutomodActionOutcome> {
		const { action, context, config, member, user, deleted } = data;

		switch (action.type) {
			case "Delete":
				if (!deleted && context.channelId && context.messageId) {
					const { channelId, messageId } = context;

					await MessageDeletions.deleteAnnounced(messageId, null, () =>
						client.deleteChannelMessage(channelId, messageId)
					);
					AuditLog.record({
						guildId: context.guildId,
						action: "message_deleted",
						actor: {
							type: AuditActorType.Automod,
							id: context.ruleId,
							name: context.ruleName
						},
						targetId: user.id,
						channelId,
						count: 1
					});
				}
				return { deleted: true, member };

			case "CreateMessage": {
				const variables = context.variables();
				const response = config.renderAutomodMessage(action.message_id, variables);

				if (!response) return { deleted: false, member };

				if (response.status === "invalid") {
					BotErrorManager.record({
						code: "invalid_response",
						guildId: config.id,
						channelId: context.channelId ?? undefined,
						ruleId: context.ruleId,
						operation: "Render an automod message."
					});
				}

				if (response.status === "ready") {
					await sendActionMessage({
						guildId: context.guildId,
						body: response.body,
						channelId: action.channel_id,
						referenceId: action.reference_id,
						deleteAfterMs: action.delete_after_ms,
						variables
					});
				}

				return { deleted: false, member };
			}

			case "DirectMessage":
				await this._sendDirectMessage({
					messageId: action.message_id,
					context,
					config,
					user
				});

				return { deleted: false, member };

			case "Rename":
				if (!member) return { deleted: false, member };

				return {
					deleted: false,
					member:
						(await replaceName({
							member,
							config,
							nickname: Nickname.censoredNickname(),
							reason: `The name matched the "${context.ruleName}" rule.`,
							auditLogReason: `Automod rule: ${context.ruleName}`
						})) ?? member
				};

			case "Alert":
				await this._sendAlert({
					messageId: action.message_id,
					context,
					config
				});

				return { deleted: false, member };

			case "AddRoles":
			case "RemoveRoles":
			case "SetRoles":
				if (!member) return { deleted: false, member };

				// Later actions build on the updated roles, since each update replaces the whole list.
				return {
					deleted: false,
					member: await applyRoleAction({
						guildId: context.guildId,
						member,
						type: action.type,
						roles: action.roles,
						reason: `Automod rule: ${context.ruleName}`
					})
				};

			case "CreateInfractions":
				await this._createInfractions({
					action,
					target: member ?? user,
					config,
					context
				});

				return { deleted: false, member };
		}
	}

	/**
	 * Issues each enabled infraction in the order warn, mute, kick, ban.
	 *
	 * A failed infraction is reported and does not stop the ones after it. When the author isn't in
	 * the server, only the ban runs, since warns, mutes, and kicks act on a member.
	 *
	 * @param data The action, its target member or user, guild configuration, and rule context.
	 */
	private static async _createInfractions(data: {
		action: Extract<ConfiguredAutomodAction, { type: "CreateInfractions" }>;
		target: Member | User;
		config: GuildConfig;
		context: AutomodExecutionContext;
	}): Promise<void> {
		const { action, target, config, context } = data;
		const isMember = "guildId" in target;

		const infractions = [
			action.warn && {
				action: InfractionAction.Warn,
				reason: action.warn.reason,
				expiresAt: toExpiration(action.warn.duration),
				notifyTarget: action.warn.notify_target
			},
			action.mute && {
				action: InfractionAction.Mute,
				reason: action.mute.reason,
				expiresAt: toExpiration(action.mute.duration),
				notifyTarget: action.mute.notify_target
			},
			action.kick && {
				action: InfractionAction.Kick,
				reason: action.kick.reason,
				expiresAt: null,
				notifyTarget: action.kick.notify_target
			},
			action.ban && {
				action: InfractionAction.Ban,
				reason: action.ban.reason,
				expiresAt: toExpiration(action.ban.duration),
				deleteMessageSeconds: action.ban.delete_message_seconds,
				notifyTarget: action.ban.notify_target
			}
		];

		for (const infraction of infractions) {
			if (!infraction) continue;
			if (!isMember && infraction.action !== InfractionAction.Ban) continue;

			try {
				await AutomaticInfractions.issueAutomaticInfraction({
					automod: true,
					target,
					config,
					actor: {
						type: AuditActorType.Automod,
						id: context.ruleId,
						name: context.ruleName
					},
					...infraction
				});
			} catch (error) {
				captureError(error, "Could not issue an automod infraction.", {
					guildId: context.guildId,
					targetId: target.id,
					ruleId: context.ruleId,
					action: infraction.action
				});
			}
		}
	}

	/**
	 * Sends a selected automod message to the member in a direct message. Members who don't accept
	 * direct messages from the server are skipped.
	 *
	 * @param data The selected message, its automod execution context, and the member to message.
	 */
	private static async _sendDirectMessage(
		data: AutomodAlertData & { readonly user: User }
	): Promise<void> {
		const { messageId, context, config, user } = data;

		const response = config.renderAutomodMessage(messageId, context.variables());
		if (!response) return;

		if (response.status === "invalid") {
			BotErrorManager.record({
				code: "invalid_response",
				guildId: config.id,
				ruleId: context.ruleId,
				operation: "Render an automod direct message."
			});
		}

		if (response.status !== "ready") return;

		// oxlint-disable-next-line no-empty-function
		await client.createDMMessage(user.id, response.body).catch(() => {});
	}

	/**
	 * Sends a selected automod message to each alert channel.
	 *
	 * @param data The selected message and its automod execution context.
	 */
	private static async _sendAlert(data: AutomodAlertData): Promise<void> {
		const { messageId, context, config } = data;

		const { webhooks } = config.data.logging.automod;
		if (!webhooks.length) return;

		const response = config.renderAutomodMessage(messageId, context.variables());
		if (!response) return;

		if (response.status === "invalid") {
			BotErrorManager.record({
				code: "invalid_response",
				guildId: config.id,
				ruleId: context.ruleId,
				operation: "Render an automod alert."
			});
		}

		if (response.status !== "ready") return;

		await Promise.all(
			webhooks.map(async webhook => {
				const credentials = parseDiscordWebhookURL(webhook.url);

				if (!credentials) {
					BotErrorManager.record({
						code: "invalid_webhook",
						guildId: config.id,
						channelId: webhook.channel_id,
						ruleId: context.ruleId,
						operation: "Send an automod alert."
					});
					return;
				}

				// One channel's failure doesn't stop the others.
				await client
					.executeWebhook(credentials.id, credentials.token, {
						...response.body,
						wait: true
					})
					.catch(error =>
						captureError(error, "Send an automod alert.", {
							guildId: config.id,
							channelId: webhook.channel_id,
							ruleId: context.ruleId
						})
					);
			})
		);
	}

	/**
	 * Creates the shared variables for an automod message.
	 *
	 * @param match The rule match being rendered.
	 * @param member The complete message author member, when available.
	 * @returns The automod and target-member variables.
	 */
	private static _createVariables(match: AutomodRuleMatch, member: Member | null) {
		return {
			...createTargetMemberVariables(member ?? match.message.author),
			...createAutomodVariables(match)
		};
	}

	/**
	 * Checks whether an action requires a complete guild member.
	 *
	 * @param action The action to inspect.
	 * @returns Whether executing the action requires a member.
	 */
	private static _needsMember(action: ConfiguredAutomodAction): boolean {
		return (
			action.type === "Rename" ||
			action.type === "CreateInfractions" ||
			action.type === "AddRoles" ||
			action.type === "RemoveRoles" ||
			action.type === "SetRoles"
		);
	}
}

/**
 * The result of executing one automod action.
 */
interface AutomodActionOutcome {
	/**
	 * Whether the source message has been deleted.
	 */
	readonly deleted: boolean;

	/**
	 * The member after the action, reflecting any role changes it made.
	 */
	readonly member: Member | null;
}

/**
 * Data required to execute one matched automod action.
 */
interface AutomodActionExecutionData {
	/**
	 * The action to execute.
	 */
	readonly action: ConfiguredAutomodAction;

	/**
	 * The actual source identity and lazy response variables.
	 */
	readonly context: AutomodExecutionContext;

	/**
	 * The message guild's configuration.
	 */
	readonly config: GuildConfig;

	/**
	 * The complete message author member, or null when they aren't in the server.
	 */
	readonly member: Member | null;

	/**
	 * The message author, which is known even when they've left the server.
	 */
	readonly user: User;

	/**
	 * Whether an earlier action deleted the source message.
	 */
	readonly deleted: boolean;
}

/**
 * Fetches a guild member, or returns null when they aren't in the guild.
 *
 * @param guildId The guild.
 * @param userId The user.
 * @returns The member, or null when Discord reports them missing.
 * @throws The REST error when Discord fails for any other reason.
 */
async function fetchMemberIfPresent(guildId: string, userId: string): Promise<Member | null> {
	try {
		return await client.fetchGuildMember(guildId, userId);
	} catch (error) {
		if (isDiscordNotFoundError(error)) return null;

		throw error;
	}
}

/**
 * Data required to send an automod alert.
 */
interface AutomodAlertData {
	/**
	 * The automod message to render.
	 */
	readonly messageId: string;

	/**
	 * The actual source identity and lazy response variables.
	 */
	readonly context: AutomodExecutionContext;

	/**
	 * The message guild's configuration.
	 */
	readonly config: GuildConfig;
}

/**
 * Converts an infraction duration into its expiration date.
 *
 * @param duration The configured duration, or null for no expiration.
 * @returns The expiration date, or null when the infraction does not expire.
 */
function toExpiration(duration: string | null): Date | null {
	const durationMs = duration === null ? null : parseDuration(duration);
	return durationMs === null ? null : new Date(Date.now() + durationMs);
}

/**
 * Source identity shared by advanced and native follow-up actions.
 */
interface AutomodExecutionContext {
	/**
	 * The guild where actions execute.
	 */
	readonly guildId: string;
	/**
	 * The source channel; absent for member-profile rules.
	 */
	readonly channelId: string | null;
	/**
	 * The original message; absent when Discord blocked it.
	 */
	readonly messageId: string | null;
	/**
	 * The configured advanced identifier or native Discord rule ID.
	 */
	readonly ruleId: string;
	/**
	 * The human-readable rule name used in role audit reasons.
	 */
	readonly ruleName: string;
	/**
	 * Resolves response variables only for actions that render a message.
	 */
	readonly variables: () => AutomodMessageRenderVariables;
}

/**
 * How long a guild's rule list is reused.
 */
const CACHE_MS = 15_000;

/**
 * How many guilds' rule lists are kept.
 */
const MAX_CACHED_GUILDS = 1_000;

/**
 * Recent rule lists by guild, oldest first. Concurrent callers share one Discord request.
 */
const CACHE = new Map<string, { expiresAt: number; value: Promise<NativeAutomodRuleSummary[]> }>();

/**
 * Lists the guild's Discord AutoMod rules, cached for 15 seconds so dashboard navigation doesn't
 * keep hitting Discord.
 *
 * @param context The authorized guild.
 * @returns The rules' names, triggers and actions.
 */
export function getNativeAutoModRules({
	guild
}: DashboardContext): Promise<NativeAutomodRuleSummary[]> {
	const cached = CACHE.get(guild.id);
	if (cached && cached.expiresAt > Date.now()) return cached.value;

	const value = client
		.fetchAutoModerationRules(guild.id)
		.then(result =>
			[...result.values()].map(rule => ({
				id: rule.id,
				name: rule.name,
				triggerType: rule.triggerType,
				enabled: rule.enabled,
				actions: rule.actions.map(action => action.type)
			}))
		)
		.catch(error => {
			if (CACHE.get(guild.id)?.value === value) CACHE.delete(guild.id);
			throw error;
		});

	CACHE.delete(guild.id);
	CACHE.set(guild.id, { expiresAt: Date.now() + CACHE_MS, value });
	if (CACHE.size > MAX_CACHED_GUILDS) CACHE.delete(CACHE.keys().next().value!);
	return value;
}
