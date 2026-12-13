import { ComponentType, MessageFlags } from "@discordjs/core";
import { DetectionAlert, DetectionCase } from "@repaint/database";
import { ResponseBody, ResponseRenderResult } from "@repaint/responses";
import { sql } from "kysely";
import { parseDiscordWebhookURL } from "@lib/Utils.js";
import { ActionOutcome } from "@lib/detection/ActionQueue.js";
import {
	AlertChannelProblem,
	AlertChannelState,
	AlertWebhook,
	ALERT_RESPONSES,
	AlertSources,
	AlertVariables,
	buildAlert
} from "@lib/detection/Alerts.js";

/**
 * Discord's error code for a webhook that no longer exists.
 */
const UNKNOWN_WEBHOOK = 10_015;

/**
 * Discord's error code for a message that no longer exists.
 */
const UNKNOWN_MESSAGE = 10_008;

/**
 * What takes the place of flagged content while the channel isn't age-restricted.
 */
const REDACTED_CONTENT = "Removed while this channel isn't age-restricted.";

/**
 * The most cases a pause counts.
 */
const MAX_MISSED_CASES = 1_000;

/**
 * The most alerts one sweep of a server brings up to date. Each costs requests to Discord, and
 * what's left is picked up by the next sweep.
 */
const SWEEP_SIZE = 25;

/**
 * Why an update can't happen however often it's tried, until something changes.
 */
const SETTLED_CODES: ReadonlySet<string> = new Set([
	"response_disabled",
	"invalid_response",
	"missing_permissions",
	"no_alert"
]);

/**
 * What an emptied alert shows when the server's own response can't be used.
 */
const BARE_REMOVED_BODY: AlertBody = {
	flags: MessageFlags.IsComponentsV2,
	components: [{ type: ComponentType.TextDisplay, content: "Alert content removed." }]
};

/**
 * Why alerts paused, as the channel and the Error Log are told.
 */
export const PAUSE_REASONS: Record<AlertChannelProblem, string> = {
	webhook_missing: "The alert webhook no longer exists.",
	wrong_channel: "The alert webhook posts to a different channel than the settings say.",
	not_age_restricted: "The alert channel isn't age-restricted.",
	not_owned: "Repaint didn't create the alert webhook.",
	unavailable: "Repaint couldn't check the alert channel."
};

/**
 * A message body, as a rendered response gives it.
 */
export type AlertBody = ResponseBody;

/**
 * Posting, editing, and deleting messages through the alert webhook.
 */
export interface AlertWebhooks {
	/**
	 * Posts a message.
	 *
	 * @param webhook The webhook.
	 * @param body The message.
	 * @returns The new message's ID.
	 */
	post(webhook: AlertWebhook, body: AlertBody): Promise<{ readonly messageId: string }>;

	/**
	 * Edits a message the webhook posted.
	 *
	 * @param webhook The webhook.
	 * @param messageId The message.
	 * @param body Its new content.
	 * @returns A promise that resolves once it's edited.
	 */
	edit(webhook: AlertWebhook, messageId: string, body: AlertBody): Promise<void>;

	/**
	 * Deletes a message the webhook posted.
	 *
	 * @param webhook The webhook.
	 * @param messageId The message.
	 * @returns A promise that resolves once it's deleted.
	 */
	remove(webhook: AlertWebhook, messageId: string): Promise<void>;
}

/**
 * A response the publisher renders, with its variables.
 */
export type AlertRender =
	| {
			readonly key: (typeof ALERT_RESPONSES)[keyof typeof ALERT_RESPONSES];
			readonly variables: AlertVariables;
	  }
	| {
			readonly key: "detection.alert_mention";
			readonly variables: {
				readonly detection_case_id: string;
				readonly detection_mentions: string;
				readonly detection_alert_url: string;
				readonly detection_is_escalated: boolean;
			};
	  }
	| {
			readonly key: "detection.alert_removed";
			readonly variables: { readonly detection_case_id: string };
	  }
	| {
			readonly key: "detection.alerts_paused";
			readonly variables: { readonly detection_pause_reason: string };
	  }
	| {
			readonly key: "detection.alerts_resumed";
			readonly variables: { readonly detection_missed_count: number };
	  };

/**
 * A failure a server can fix.
 */
export type AlertFault =
	| { readonly code: "detection_alert_channel"; readonly problem: AlertChannelProblem }
	| { readonly code: "invalid_response"; readonly responseKey: string }
	| { readonly code: "missing_permissions" };

/**
 * A server's alert settings.
 */
export interface AlertSettings {
	/** The alert webhook, if the server set one. */
	readonly webhook: AlertWebhook | null;

	/** The roles a new alert mentions. */
	readonly mentionRoles: readonly string[];

	/** When an open case mentions its roles again. */
	readonly mentionAgain: "never" | "escalation" | "band";
}

/**
 * The least time between two mentions of one case for a climbing score.
 */
const SCORE_MENTION_GAP_MS = 10 * 60_000;

/**
 * What the publisher works with.
 */
export interface PublisherDependencies extends AlertSources {
	/** Posting, editing, and deleting through the alert webhook. */
	readonly webhooks: AlertWebhooks;

	/**
	 * Reads the clock.
	 *
	 * @returns The current time.
	 */
	now(): Date;

	/**
	 * Gets a server's alert settings.
	 *
	 * @param guildId The server.
	 * @returns Its alert webhook and mention roles.
	 */
	settings(guildId: string): Promise<AlertSettings>;

	/**
	 * Checks the alert channel as Discord has it now.
	 *
	 * @param guildId The server.
	 * @param webhook The alert webhook.
	 * @returns The channel's state.
	 */
	checkChannel(guildId: string, webhook: AlertWebhook): Promise<AlertChannelState>;

	/**
	 * Forgets what was known about where a channel's webhooks post.
	 *
	 * @param guildId The server.
	 * @param channelId The channel.
	 */
	forgetChannel(guildId: string, channelId: string): void;

	/**
	 * Renders one of the server's alert responses.
	 *
	 * @param guildId The server.
	 * @param request The response and its variables.
	 * @returns The rendered response.
	 */
	render(guildId: string, request: AlertRender): Promise<ResponseRenderResult>;

	/**
	 * Reports a failure the server can fix.
	 *
	 * @param guildId The server.
	 * @param fault What went wrong.
	 */
	report(guildId: string, fault: AlertFault): void;

	/**
	 * Hears of an unexpected failure.
	 *
	 * @param error What went wrong.
	 * @param guildId The server.
	 */
	onError(error: unknown, guildId: string): void;
}

/**
 * Whether a call asks for the case to be alerted, or only brings its alert up to date.
 */
type Intent = "alert" | "update";

/**
 * One alert to post or edit.
 */
interface Delivery {
	/** The case. */
	readonly detectionCase: DetectionCase;

	/** The alert webhook. */
	readonly webhook: AlertWebhook;

	/** The webhook's ID. */
	readonly webhookId: string;

	/** The roles a new alert mentions. */
	readonly mentionRoles: readonly string[];

	/** When an open case mentions its roles again. */
	readonly mentionAgain: AlertSettings["mentionAgain"];

	/** Whether the case is alerted, or its alert only brought up to date. */
	readonly intent: Intent;

	/** The case's alert, if the current webhook posted it. */
	readonly own: DetectionAlert | undefined;

	/** Whether the case opened, reached a new highest band, or was escalated just now. */
	readonly isFresh: boolean;

	/** Whether a flow escalated it just now. */
	readonly isEscalation: boolean;
}

/**
 * Publishes each case's one alert to the server's age-restricted alert channel and keeps it up to
 * date. The channel is checked again right before every post and edit, and anything that can't be
 * confirmed pauses alerts: cases are still recorded, the channel is told once without any content,
 * and it's told how many alerts it missed once they resume. Discord and the server's settings are
 * passed in, so it runs against fakes in tests.
 */
export class AlertPublisher {
	/**
	 * One call at a time for each case, so two never both post.
	 */
	private readonly _turns = new Map<string, Promise<unknown>>();

	/**
	 * Updates asked for that haven't started.
	 */
	private readonly _waitingUpdates = new Map<string, Promise<ActionOutcome>>();

	/**
	 * When each case last mentioned its roles for a climbing score.
	 * shortcut: kept in memory, so a restart allows one early mention; store it if that matters.
	 */
	private readonly _scoreMentions = new Map<string, number>();

	/**
	 * Removals of content still under way.
	 */
	private readonly _background = new Set<Promise<unknown>>();

	/**
	 * What the publisher works with.
	 */
	private readonly _dependencies: PublisherDependencies;

	/**
	 * @param dependencies What the publisher works with.
	 */
	public constructor(dependencies: PublisherDependencies) {
		this._dependencies = dependencies;
	}

	/**
	 * Alerts a case, for a Notify action: posts its alert, or edits it in place. An alert is never
	 * deleted and posted again, which would leave a ghost mention; a case mentions its roles again
	 * only as the server's settings say, with a note under its alert.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @returns How it went.
	 */
	public publish(guildId: string, caseId: string): Promise<ActionOutcome> {
		return this._inTurn(guildId, caseId, () => this._send(guildId, caseId, "alert"));
	}

	/**
	 * Brings a case's alert up to date after it changed, if it has one. It never mentions anyone.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @returns How it went.
	 */
	public update(guildId: string, caseId: string): Promise<ActionOutcome> {
		const key = `${guildId}:${caseId}`;
		const waiting = this._waitingUpdates.get(key);

		// One that hasn't started yet will show every change made so far.
		if (waiting) return waiting;

		const queued = this._inTurn(guildId, caseId, () => {
			this._waitingUpdates.delete(key);

			return this._send(guildId, caseId, "update");
		});

		this._waitingUpdates.set(key, queued);

		return queued.finally(() => {
			if (this._waitingUpdates.get(key) === queued) this._waitingUpdates.delete(key);
		});
	}

	/**
	 * Checks the server's alert channel when something about it may have changed, removing content
	 * from its alerts if it stopped being age-restricted.
	 *
	 * @param guildId The server.
	 * @returns A promise that resolves once it's checked.
	 */
	public async checkChannelNow(guildId: string): Promise<void> {
		const { webhook } = await this._dependencies.settings(guildId);

		if (!webhook) return;

		const state = await this._dependencies.checkChannel(guildId, webhook);

		if (state.status === "paused") await this._pause(guildId, webhook, state.problem, null);
	}

	/**
	 * Brings a server's alerts in line with what AI Auto Moderation still keeps: one whose case is
	 * gone is emptied and forgotten, and one whose case changed, whose text was removed, or whose
	 * content was removed while the channel couldn't hold it, is updated.
	 *
	 * @param guildId The server.
	 * @returns A promise that resolves once the due alerts are handled.
	 */
	public async sweep(guildId: string): Promise<void> {
		const { webhook } = await this._dependencies.settings(guildId);
		const state = webhook ? await this._dependencies.checkChannel(guildId, webhook) : null;
		// Nothing can be brought up to date without a usable channel. Emptying the alert of a case
		// that's gone only takes content away, so that still happens.
		const isUsable = state?.status === "ready";

		if (webhook && state?.status === "paused")
			await this._pause(guildId, webhook, state.problem, null);

		for (const alert of await this._dueAlerts(guildId, isUsable)) {
			try {
				if (alert.found === null) {
					await this._remove(guildId, alert.case_id);
					continue;
				}

				const outcome = await this.update(guildId, alert.case_id);

				// Trying again wouldn't help these, so the alert isn't picked again until
				// something changes.
				if (!outcome.ok && SETTLED_CODES.has(outcome.errorCode))
					await this._markChecked(guildId, alert.case_id);
			} catch (error) {
				this._dependencies.onError(error, guildId);
			}
		}
	}

	/**
	 * Waits for removals of content still under way.
	 *
	 * @returns A promise that resolves once none is left.
	 */
	public async idle(): Promise<void> {
		while (this._background.size) await Promise.allSettled(this._background);
	}

	/**
	 * Finds a server's alerts that are out of date.
	 *
	 * @param guildId The server.
	 * @param isUsable Whether the alert channel can be posted in. Without it, only alerts of cases
	 * that are gone are due.
	 * @returns The alerts, oldest first, and whether their case still exists.
	 */
	private _dueAlerts(
		guildId: string,
		isUsable: boolean
	): Promise<{ readonly case_id: string; readonly found: string | null }[]> {
		return this._dependencies.database
			.selectFrom("DetectionAlert as alert")
			.leftJoin("DetectionCase as case", join =>
				join
					.onRef("case.guild_id", "=", "alert.guild_id")
					.onRef("case.id", "=", "alert.case_id")
			)
			.select(["alert.case_id", "case.id as found"])
			.where("alert.guild_id", "=", guildId)
			.$if(!isUsable, query => query.where("case.id", "is", null))
			.where(eb =>
				eb.or([
					eb("case.id", "is", null),
					eb("alert.is_redacted", "=", true),
					eb("case.updated_at", ">", eb.ref("alert.updated_at")),
					eb.and([
						eb("alert.shows_content", "=", true),
						eb.exists(
							eb
								.selectFrom("DetectionCaseSignal as link")
								.innerJoin("DetectionSignal as signal", join =>
									join
										.onRef("signal.guild_id", "=", "link.guild_id")
										.onRef("signal.id", "=", "link.signal_id")
								)
								.select("signal.id")
								.whereRef("link.guild_id", "=", "alert.guild_id")
								.whereRef("link.case_id", "=", "alert.case_id")
								.whereRef(
									"signal.content_removed_at",
									">",
									"alert.updated_at"
								)
						)
					])
				])
			)
			.orderBy("alert.updated_at")
			.limit(SWEEP_SIZE)
			.execute();
	}

	/**
	 * Posts or edits a case's alert, once its channel is confirmed usable.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @param intent Whether the case is alerted, or its alert only brought up to date.
	 * @returns How it went.
	 */
	private async _send(guildId: string, caseId: string, intent: Intent): Promise<ActionOutcome> {
		const { database } = this._dependencies;
		const existing = await database
			.selectFrom("DetectionAlert")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("case_id", "=", caseId)
			.executeTakeFirst();

		if (intent === "update" && !existing) return skipped("no_alert");

		const detectionCase = await database
			.selectFrom("DetectionCase")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("id", "=", caseId)
			.executeTakeFirst();

		if (!detectionCase) return skipped("no_case");

		const settings = await this._dependencies.settings(guildId);

		if (!settings.webhook) return skipped("no_alert_channel");

		const state = await this._dependencies.checkChannel(guildId, settings.webhook);

		if (state.status === "unset") return skipped("no_alert_channel");

		if (state.status === "paused") {
			await this._pause(
				guildId,
				settings.webhook,
				state.problem,
				intent === "alert" ? caseId : null
			);

			return failed("alerts_paused");
		}

		await this._resume(guildId, settings.webhook);

		const webhookId = webhookIdOf(settings.webhook);
		// A webhook can only edit its own messages.
		const own = existing?.webhook_id === webhookId ? existing : undefined;
		// Escalating alerts afresh once, whatever the band.
		const isNewlyEscalated = detectionCase.escalated_at !== null && !own?.is_escalated;
		const isFresh =
			intent === "alert" && (!own || detectionCase.band > own.band || isNewlyEscalated);

		if (!isFresh && !own) return skipped("no_alert");

		return this._deliver({
			detectionCase,
			webhook: settings.webhook,
			webhookId,
			mentionRoles: settings.mentionRoles,
			mentionAgain: settings.mentionAgain,
			intent,
			own,
			isFresh,
			isEscalation: isNewlyEscalated
		});
	}

	/**
	 * Renders a case's alert and posts or edits it.
	 *
	 * @param delivery The alert.
	 * @returns How it went.
	 */
	private async _deliver(delivery: Delivery): Promise<ActionOutcome> {
		const { detectionCase, webhook, mentionRoles, own, isFresh } = delivery;
		const guildId = detectionCase.guild_id;
		const key = ALERT_RESPONSES[detectionCase.status];
		// An edit can't mention anyone, so only a new alert names the roles.
		const { variables, showsContent } = await buildAlert(this._dependencies, detectionCase, {
			mentions:
				isFresh && !own ? mentionRoles.map(id => `<@&${id}>`).join(" ") || null : null
		});
		const rendered = await this._dependencies.render(guildId, { key, variables });

		// A server can turn a response off.
		if (rendered.status === "skipped") return skipped("response_disabled");

		if (rendered.status !== "ready") {
			this._dependencies.report(guildId, { code: "invalid_response", responseKey: key });

			return failed("invalid_response");
		}

		const body: AlertBody = { ...rendered.body };

		try {
			if (own) {
				const isEdited = await this._edit(delivery, own, body, showsContent);

				if (isEdited) {
					if (isFresh) {
						await this._recordRaise(delivery);
						await this._mentionAgain(delivery, own.message_id);
					}

					return { ok: true };
				}
				// Someone deleted the alert. Only asking to alert the case brings it back.
				if (delivery.intent === "update") return skipped("alert_deleted");
			}

			const { messageId } = await this._dependencies.webhooks.post(webhook, {
				...body,
				// Only the alert roles are ever mentioned, whatever the template says, and only
				// on a new alert.
				allowed_mentions: { parse: [], roles: isFresh && !own ? [...mentionRoles] : [] }
			});

			await this._record(delivery, messageId, showsContent);

			return { ok: true };
		} catch (error) {
			return this._failed(delivery, error);
		}
	}

	/**
	 * Edits a case's alert in place.
	 *
	 * @param delivery The alert.
	 * @param own The existing alert.
	 * @param body Its new content.
	 * @param showsContent Whether it quotes flagged text.
	 * @returns Whether it was edited, or false when the message was deleted.
	 */
	private async _edit(
		delivery: Delivery,
		own: DetectionAlert,
		body: AlertBody,
		showsContent: boolean
	): Promise<boolean> {
		const guildId = delivery.detectionCase.guild_id;

		try {
			await this._dependencies.webhooks.edit(delivery.webhook, own.message_id, {
				...body,
				allowed_mentions: { parse: [] }
			});
			await this._markShown(guildId, delivery.detectionCase.id, showsContent, false);

			return true;
		} catch (error) {
			if (errorCode(error) !== UNKNOWN_MESSAGE) throw error;

			await this._forget(guildId, delivery.detectionCase.id);

			return false;
		}
	}

	/**
	 * Records the band and escalation an edited alert now shows, so they're not alerted again.
	 *
	 * @param delivery The alert.
	 * @returns A promise that resolves once it's recorded.
	 */
	private async _recordRaise(delivery: Delivery): Promise<void> {
		const { detectionCase } = delivery;

		await this._dependencies.database
			.updateTable("DetectionAlert")
			.set({
				band: detectionCase.band,
				is_escalated: detectionCase.escalated_at !== null,
				updated_at: this._dependencies.now()
			})
			.where("guild_id", "=", detectionCase.guild_id)
			.where("case_id", "=", detectionCase.id)
			.execute();
	}

	/**
	 * Mentions a case's roles again with a note under its alert, if the server asked for that, so
	 * moderators hear it got worse without the alert being posted again. A failure is only
	 * reported, since the alert itself is up to date.
	 *
	 * @param delivery The alert.
	 * @param messageId The alert's message.
	 * @returns A promise that resolves once it's posted, skipped, or reported.
	 */
	private async _mentionAgain(delivery: Delivery, messageId: string): Promise<void> {
		const { detectionCase, webhook, mentionRoles, mentionAgain, isEscalation } = delivery;
		const guildId = detectionCase.guild_id;
		const key = `${guildId}:${detectionCase.id}`;
		const now = this._dependencies.now().getTime();

		if (!mentionRoles.length || mentionAgain === "never") return;
		if (!isEscalation) {
			if (mentionAgain !== "band") return;
			if (now - (this._scoreMentions.get(key) ?? 0) < SCORE_MENTION_GAP_MS) return;

			this._scoreMentions.set(key, now);
		}

		try {
			const rendered = await this._dependencies.render(guildId, {
				key: "detection.alert_mention",
				variables: {
					detection_case_id: detectionCase.id,
					detection_mentions: mentionRoles.map(id => `<@&${id}>`).join(" "),
					detection_alert_url: `https://discord.com/channels/${guildId}/${webhook.channel_id}/${messageId}`,
					detection_is_escalated: isEscalation
				}
			});

			if (rendered.status === "ready")
				await this._dependencies.webhooks.post(webhook, {
					...rendered.body,
					allowed_mentions: { parse: [], roles: [...mentionRoles] }
				});
		} catch (error) {
			this._dependencies.onError(error, guildId);
		}
	}

	/**
	 * Handles a failed post or edit: a deleted webhook pauses alerts, and a missing permission is
	 * reported.
	 *
	 * @param delivery The alert.
	 * @param error What went wrong.
	 * @returns How it went.
	 * @throws The error, when it's neither.
	 */
	private async _failed(delivery: Delivery, error: unknown): Promise<ActionOutcome> {
		const { detectionCase, webhook } = delivery;
		const guildId = detectionCase.guild_id;

		if (errorCode(error) === UNKNOWN_WEBHOOK) {
			this._dependencies.forgetChannel(guildId, webhook.channel_id);
			await this._pause(
				guildId,
				webhook,
				"webhook_missing",
				delivery.intent === "alert" ? detectionCase.id : null
			);

			return failed("alerts_paused");
		}

		if (!isForbidden(error)) throw error;

		this._dependencies.report(guildId, { code: "missing_permissions" });

		return failed("missing_permissions");
	}

	/**
	 * Records that alerts can't be sent, counts the case whose alert is missed, and tells the
	 * channel once when that can be done safely.
	 *
	 * @param guildId The server.
	 * @param webhook The alert webhook.
	 * @param problem Why the channel can't be used.
	 * @param missedCaseId The case whose alert is missed, if one is.
	 * @returns A promise that resolves once the pause is recorded.
	 */
	private async _pause(
		guildId: string,
		webhook: AlertWebhook,
		problem: AlertChannelProblem,
		missedCaseId: string | null
	): Promise<void> {
		const { database } = this._dependencies;

		await database
			.insertInto("DetectionAlertPause")
			.values({ guild_id: guildId, problem, paused_at: this._dependencies.now() })
			.onConflict(conflict => conflict.column("guild_id").doUpdateSet({ problem }))
			.execute();

		if (missedCaseId)
			await database
				.updateTable("DetectionAlertPause")
				.set({
					missed_case_ids: sql<
						string[]
					>`array_append(missed_case_ids, ${missedCaseId})`
				})
				.where("guild_id", "=", guildId)
				.where(sql<boolean>`NOT (${missedCaseId} = ANY(missed_case_ids))`)
				.where(sql<boolean>`cardinality(missed_case_ids) < ${MAX_MISSED_CASES}`)
				.execute();

		this._dependencies.report(guildId, { code: "detection_alert_channel", problem });

		// Only a channel known to be the configured one is posted in. The notice holds nothing
		// that was flagged.
		if (problem !== "not_age_restricted") return;

		// What the channel already holds comes out too. Waiting here would hold up the caller
		// behind every edit.
		this._inBackground(guildId, this._redactChannel(guildId, webhook));

		const claimed = await database
			.updateTable("DetectionAlertPause")
			.set({ is_noticed: true })
			.where("guild_id", "=", guildId)
			.where("is_noticed", "=", false)
			.returning("guild_id")
			.executeTakeFirst();

		if (claimed)
			await this._notice(guildId, webhook, {
				key: "detection.alerts_paused",
				variables: { detection_pause_reason: PAUSE_REASONS[problem] }
			});
	}

	/**
	 * Ends a pause, saying how many alerts it missed.
	 *
	 * @param guildId The server.
	 * @param webhook The alert webhook.
	 * @returns A promise that resolves once the pause is over.
	 */
	private async _resume(guildId: string, webhook: AlertWebhook): Promise<void> {
		const ended = await this._dependencies.database
			.deleteFrom("DetectionAlertPause")
			.where("guild_id", "=", guildId)
			.returningAll()
			.executeTakeFirst();

		if (ended && (ended.is_noticed || ended.missed_case_ids.length))
			await this._notice(guildId, webhook, {
				key: "detection.alerts_resumed",
				variables: { detection_missed_count: ended.missed_case_ids.length }
			});
	}

	/**
	 * Removes flagged content from every alert the webhook posted in its channel.
	 *
	 * @param guildId The server.
	 * @param webhook The alert webhook.
	 * @returns A promise that resolves once every alert is handled.
	 */
	private async _redactChannel(guildId: string, webhook: AlertWebhook): Promise<void> {
		const alerts = await this._dependencies.database
			.selectFrom("DetectionAlert")
			.select("case_id")
			.where("guild_id", "=", guildId)
			.where("channel_id", "=", webhook.channel_id)
			.where("webhook_id", "=", webhookIdOf(webhook))
			.where("shows_content", "=", true)
			.orderBy("updated_at", "desc")
			.execute();

		for (const { case_id: caseId } of alerts)
			await this._inTurn(guildId, caseId, () =>
				this._redact(guildId, caseId, webhook)
			).catch((error: unknown) => this._dependencies.onError(error, guildId));
	}

	/**
	 * Edits one alert to hold nothing flagged. Taking content out is safe whatever the channel's
	 * state, so this doesn't wait for it to be usable.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @param webhook The alert webhook.
	 * @returns A promise that resolves once it's edited.
	 */
	private async _redact(guildId: string, caseId: string, webhook: AlertWebhook): Promise<void> {
		const { database } = this._dependencies;
		const detectionCase = await database
			.selectFrom("DetectionCase")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("id", "=", caseId)
			.executeTakeFirst();
		const alert = await database
			.selectFrom("DetectionAlert")
			.selectAll()
			.where("guild_id", "=", guildId)
			.where("case_id", "=", caseId)
			.executeTakeFirst();

		if (!alert?.shows_content || !detectionCase) return;

		const { variables } = await buildAlert(this._dependencies, detectionCase, {
			mentions: null,
			withoutContent: REDACTED_CONTENT
		});

		await this._empty(guildId, webhook, alert.message_id, {
			key: ALERT_RESPONSES[detectionCase.status],
			variables
		});
		await this._markShown(guildId, caseId, false, true);
	}

	/**
	 * Empties the alert of a case whose data is gone, and forgets it.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @returns A promise that resolves once it's handled.
	 */
	private async _remove(guildId: string, caseId: string): Promise<void> {
		await this._inTurn(guildId, caseId, async () => {
			const alert = await this._dependencies.database
				.selectFrom("DetectionAlert")
				.selectAll()
				.where("guild_id", "=", guildId)
				.where("case_id", "=", caseId)
				.executeTakeFirst();

			if (!alert) return;

			const { webhook } = await this._dependencies.settings(guildId);

			// Only the webhook that posted an alert can edit it. With it gone, nothing more can be
			// done.
			if (webhook && webhookIdOf(webhook) === alert.webhook_id)
				await this._empty(guildId, webhook, alert.message_id, {
					key: "detection.alert_removed",
					variables: { detection_case_id: caseId }
				});

			await this._forget(guildId, caseId);
		});
	}

	/**
	 * Replaces a message with one holding nothing flagged, falling back to a bare one if the
	 * server's response can't be used.
	 *
	 * @param guildId The server.
	 * @param webhook The alert webhook.
	 * @param messageId The message.
	 * @param request The response to show, and its variables.
	 * @returns A promise that resolves once it's edited, or found gone.
	 */
	private async _empty(
		guildId: string,
		webhook: AlertWebhook,
		messageId: string,
		request: AlertRender
	): Promise<void> {
		const rendered = await this._dependencies
			.render(guildId, request)
			.catch((error: unknown) => {
				this._dependencies.onError(error, guildId);

				return null;
			});
		const body: AlertBody = rendered?.status === "ready" ? rendered.body : BARE_REMOVED_BODY;

		try {
			await this._dependencies.webhooks.edit(webhook, messageId, {
				...body,
				allowed_mentions: { parse: [] }
			});
		} catch (error) {
			const code = errorCode(error);

			if (code !== UNKNOWN_MESSAGE && code !== UNKNOWN_WEBHOOK) throw error;
		}
	}

	/**
	 * Runs work that callers don't wait for, reporting its failures.
	 *
	 * @param guildId The server.
	 * @param work The work.
	 */
	private _inBackground(guildId: string, work: Promise<unknown>): void {
		const tracked = work
			.catch((error: unknown) => this._dependencies.onError(error, guildId))
			.finally(() => this._background.delete(tracked));

		this._background.add(tracked);
	}

	/**
	 * Records what an alert shows after an edit.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @param showsContent Whether it quotes flagged text.
	 * @param isRedacted Whether its content was removed for its channel.
	 * @returns A promise that resolves once it's recorded.
	 */
	private async _markShown(
		guildId: string,
		caseId: string,
		showsContent: boolean,
		isRedacted: boolean
	): Promise<void> {
		await this._dependencies.database
			.updateTable("DetectionAlert")
			.set({
				shows_content: showsContent,
				is_redacted: isRedacted,
				updated_at: this._dependencies.now()
			})
			.where("guild_id", "=", guildId)
			.where("case_id", "=", caseId)
			.execute();
	}

	/**
	 * Marks an alert as looked at, leaving what it shows as it was.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @returns A promise that resolves once it's recorded.
	 */
	private async _markChecked(guildId: string, caseId: string): Promise<void> {
		await this._dependencies.database
			.updateTable("DetectionAlert")
			.set({ is_redacted: false, updated_at: this._dependencies.now() })
			.where("guild_id", "=", guildId)
			.where("case_id", "=", caseId)
			.execute();
	}

	/**
	 * Posts a notice about alerts themselves. A failure is only reported.
	 *
	 * @param guildId The server.
	 * @param webhook The alert webhook.
	 * @param request The notice and its variables.
	 * @returns A promise that resolves once it's posted or reported.
	 */
	private async _notice(
		guildId: string,
		webhook: AlertWebhook,
		request: AlertRender
	): Promise<void> {
		try {
			const rendered = await this._dependencies.render(guildId, request);

			if (rendered.status === "ready")
				await this._dependencies.webhooks.post(webhook, {
					...rendered.body,
					allowed_mentions: { parse: [] }
				});
		} catch (error) {
			this._dependencies.onError(error, guildId);
		}
	}

	/**
	 * Records a newly posted alert.
	 *
	 * @param delivery The alert.
	 * @param messageId Its message.
	 * @param showsContent Whether it quotes flagged text.
	 * @returns A promise that resolves once it's recorded.
	 */
	private async _record(
		delivery: Delivery,
		messageId: string,
		showsContent: boolean
	): Promise<void> {
		const { detectionCase, webhook, webhookId } = delivery;
		const values = {
			shows_content: showsContent,
			is_redacted: false,
			channel_id: webhook.channel_id,
			webhook_id: webhookId,
			message_id: messageId,
			band: detectionCase.band,
			is_escalated: detectionCase.escalated_at !== null,
			updated_at: this._dependencies.now()
		};

		await this._dependencies.database
			.insertInto("DetectionAlert")
			.values({ ...values, guild_id: detectionCase.guild_id, case_id: detectionCase.id })
			.onConflict(conflict =>
				conflict.columns(["guild_id", "case_id"]).doUpdateSet(values)
			)
			.execute();
	}

	/**
	 * Forgets a case's alert.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @returns A promise that resolves once it's forgotten.
	 */
	private async _forget(guildId: string, caseId: string): Promise<void> {
		await this._dependencies.database
			.deleteFrom("DetectionAlert")
			.where("guild_id", "=", guildId)
			.where("case_id", "=", caseId)
			.execute();
	}

	/**
	 * Runs work for a case after any other for it has finished.
	 *
	 * @param guildId The server.
	 * @param caseId The case.
	 * @param send The work.
	 * @returns The work's result.
	 */
	private async _inTurn<Result>(
		guildId: string,
		caseId: string,
		send: () => Promise<Result>
	): Promise<Result> {
		const key = `${guildId}:${caseId}`;
		const turn = (this._turns.get(key) ?? Promise.resolve())
			.catch(() => undefined)
			.then(send);

		this._turns.set(key, turn);

		try {
			return await turn;
		} finally {
			if (this._turns.get(key) === turn) this._turns.delete(key);
		}
	}
}

/**
 * Gets a webhook's ID from its URL.
 *
 * @param webhook The webhook.
 * @returns Its ID, or an empty string when the URL isn't a webhook's.
 */
function webhookIdOf(webhook: AlertWebhook): string {
	return parseDiscordWebhookURL(webhook.url)?.id ?? "";
}

/**
 * Builds a failed outcome.
 *
 * @param errorCode Why it failed.
 * @returns The outcome.
 */
function failed(errorCode: string): ActionOutcome {
	return { ok: false, errorCode };
}

/**
 * Builds the outcome of an alert left unsent on purpose.
 *
 * @param errorCode Why.
 * @returns The outcome.
 */
function skipped(errorCode: string): ActionOutcome {
	return { ok: false, errorCode, isSkipped: true };
}

/**
 * Reads a Discord error's code.
 *
 * @param error What was thrown.
 * @returns Its code, if it has one.
 */
function errorCode(error: unknown): unknown {
	return typeof error === "object" && error !== null && "code" in error ? error.code : null;
}

/**
 * Checks whether Discord refused a request for a missing permission.
 *
 * @param error What was thrown.
 * @returns Whether it did.
 */
function isForbidden(error: unknown): boolean {
	return (
		typeof error === "object" && error !== null && "status" in error && error.status === 403
	);
}
