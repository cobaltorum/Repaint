import { AllowedMentionsTypes, EditWebhookMessageOptions, Snowflake } from "@discordjs/core";
import { DiscordAPIError } from "@discordjs/rest";
import { ResponseBody, ResponseRenderResult, usesComponentsV2 } from "@repaint/responses";
import { BanRequestStatus, MessageReportStatus, ReviewReminderKind } from "@repaint/database";
import { BotErrorManager } from "@lib/BotErrors.js";
import { captureError, parseDiscordWebhookURL } from "@lib/Utils.js";
import { client, database } from "@root/Runtime.js";
import { ConfigManager } from "@config/ConfigManager.js";
import { GuildConfig } from "@config/GuildConfig.js";

/**
 * The most roles one message may allow to be mentioned.
 */
const MAX_MENTIONED_ROLES = 100;

/**
 * What can be pinged for a new review besides roles.
 */
const MASS_MENTIONS: ReadonlySet<string> = new Set(["here", "everyone"]);

/**
 * Writes the mentions of whoever is pinged for a new review.
 *
 * @param notifyRoles The configured role IDs, which may include `here` and `everyone`.
 * @returns The mentions, or null when nobody is pinged.
 */
export function formatNotifyMentions(notifyRoles: readonly string[]): string | null {
	return (
		notifyRoles
			.map(value => (MASS_MENTIONS.has(value) ? `@${value}` : `<@&${value}>`))
			.join(" ") || null
	);
}

/**
 * The error codes Discord returns when a Components V2 message is edited with a classic body.
 */
const COMPONENTS_V2_REFUSAL_CODES = [
	"MESSAGE_CANNOT_USE_LEGACY_FIELDS_WITH_COMPONENTS_V2",
	"MESSAGE_CANNOT_REMOVE_COMPONENTS_V2_FLAG"
];

/**
 * Prepares a review message to be posted. Whatever the response allows, only the configured
 * roles are pinged, so mentions quoted from a reported message never ping anyone.
 *
 * @param body The rendered response.
 * @param notifyRoles The configured role IDs, which may include `here` and `everyone`.
 * @returns The body to post.
 */
export function prepareReviewPost(
	body: ResponseBody,
	notifyRoles: readonly string[]
): ResponseBody {
	const roleIds = notifyRoles
		.filter(role => !MASS_MENTIONS.has(role))
		.slice(0, MAX_MENTIONED_ROLES);

	return {
		...body,
		allowed_mentions: {
			// Parsing `everyone` covers both mentions wherever they are, so text people wrote has
			// them broken where its response variables are built.
			parse: notifyRoles.some(role => MASS_MENTIONS.has(role))
				? [AllowedMentionsTypes.Everyone]
				: [],
			roles: [...new Set(roleIds)]
		}
	};
}

/**
 * Prepares a review message's edit, which pings nobody. A Components V2 body also clears the
 * content and embeds a classic message had, since Discord refuses them beside its components.
 *
 * @param body The rendered response.
 * @returns The body to edit the message with.
 */
export function prepareReviewEdit(body: ResponseBody): EditWebhookMessageOptions {
	const cleared = usesComponentsV2(body) ? { content: null, embeds: [] } : {};
	return { ...body, ...cleared, allowed_mentions: { parse: [] } };
}

/**
 * Checks whether Discord refused an edit because the message uses Components V2 and the new body
 * doesn't.
 *
 * @param error The thrown error.
 * @returns Whether the edit was refused for that reason.
 */
export function isComponentsV2Refusal(error: unknown): boolean {
	if (!(error instanceof DiscordAPIError)) return false;

	const details = JSON.stringify("errors" in error.rawError ? error.rawError.errors : null);
	return COMPONENTS_V2_REFUSAL_CODES.some(code => details.includes(`"${code}"`));
}

/**
 * Options for {@link editReviewMessage}.
 */
export interface EditReviewMessageOptions<Result> {
	/**
	 * The server whose message is edited.
	 */
	readonly guildId: string;

	/**
	 * The response key the body was rendered from, for the Error Log.
	 */
	readonly responseKey: string;

	/**
	 * What the Error Log says Repaint was doing.
	 */
	readonly operation: string;

	/**
	 * The rendered response.
	 */
	readonly body: ResponseBody;

	/**
	 * Renders the response's default with the same variables.
	 */
	renderDefault(): ResponseRenderResult;

	/**
	 * Edits the message with a prepared body.
	 */
	edit(body: EditWebhookMessageOptions): Promise<Result>;
}

/**
 * Edits a review message with its response. Discord can't turn a Components V2 message back into a
 * classic one, so when a server's own classic response is refused that way, the default is sent in
 * its place and the Error Log says so.
 *
 * @param options The message, its response, and how to edit it.
 * @returns What the edit returned.
 * @throws The edit's error when it failed for another reason, or the default couldn't stand in.
 */
export async function editReviewMessage<Result>(
	options: EditReviewMessageOptions<Result>
): Promise<Result> {
	try {
		return await options.edit(prepareReviewEdit(options.body));
	} catch (error) {
		if (usesComponentsV2(options.body) || !isComponentsV2Refusal(error)) throw error;

		const standard = options.renderDefault();

		// A default that isn't Components V2 either would be refused the same way.
		if (standard.status !== "ready" || !usesComponentsV2(standard.body)) throw error;

		const result = await options.edit(prepareReviewEdit(standard.body));

		BotErrorManager.record({
			code: "review_response_format",
			guildId: options.guildId,
			operation: options.operation,
			responseKey: options.responseKey
		});

		return result;
	}
}

/**
 * What waits for review in one server.
 */
interface WaitingItems {
	/** The server. */
	readonly guildId: Snowflake;

	/** How many items wait. */
	readonly count: number;

	/** When the oldest began to wait. */
	readonly oldestAt: Date;
}

/**
 * The item that has waited longest.
 */
interface OldestItem {
	/** Its ID. */
	readonly id: number;

	/** Who it's about. */
	readonly targetId: string;

	/** Its review message, when it has one. */
	readonly reviewMessageId: string | null;

	/** The channel its review message is in, when known. */
	readonly reviewChannelId: string | null;
}

/**
 * Posts each feature's review reminder where something has waited longer than the server allows,
 * no more often than it allows.
 */
export async function processReviewReminders(): Promise<void> {
	await Promise.all([processReportReminders(), processBanRequestReminders()]);
}

/**
 * Reminds reviewers of waiting message reports.
 */
async function processReportReminders(): Promise<void> {
	const waiting = await database
		.selectFrom("MessageReport")
		.select(({ fn }) => [
			"guild_id",
			fn.countAll<string>().as("count"),
			fn.min("reported_at").as("oldest_at")
		])
		.where("status", "=", MessageReportStatus.Pending)
		.groupBy("guild_id")
		.execute();

	for (const row of waiting)
		await remind(
			{ guildId: row.guild_id, count: Number(row.count), oldestAt: row.oldest_at },
			ReviewReminderKind.MessageReports
		).catch((error: unknown) => {
			captureError(error, "Send a message report reminder.", { guildId: row.guild_id });
		});
}

/**
 * Reminds reviewers of waiting ban requests.
 */
async function processBanRequestReminders(): Promise<void> {
	const waiting = await database
		.selectFrom("BanRequest")
		.select(({ fn }) => [
			"guild_id",
			fn.countAll<string>().as("count"),
			fn.min("requested_at").as("oldest_at")
		])
		.where("status", "=", BanRequestStatus.Pending)
		.groupBy("guild_id")
		.execute();

	for (const row of waiting)
		await remind(
			{ guildId: row.guild_id, count: Number(row.count), oldestAt: row.oldest_at },
			ReviewReminderKind.BanRequests
		).catch((error: unknown) => {
			captureError(error, "Send a ban request reminder.", { guildId: row.guild_id });
		});
}

/**
 * Posts one server's reminder for a feature when it's due.
 *
 * @param waiting What waits in the server.
 * @param kind The feature.
 */
async function remind(waiting: WaitingItems, kind: ReviewReminderKind): Promise<void> {
	const config = await ConfigManager.getGuildConfig(waiting.guildId);
	const settings =
		kind === ReviewReminderKind.MessageReports
			? config.data.message_reports
			: config.data.ban_requests;
	const reminder = settings.reminder;
	const now = Date.now();

	if (!settings.enabled || !reminder.enabled || !settings.webhook) return;
	if (waiting.oldestAt.getTime() > now - reminder.after_ms) return;

	const webhook = parseDiscordWebhookURL(settings.webhook.url);

	if (!webhook) {
		BotErrorManager.record({
			code: "invalid_webhook",
			guildId: config.id,
			operation: "Post a review reminder."
		});
		return;
	}

	if (!(await claimReminder(waiting.guildId, kind, reminder.repeat_ms, now))) return;

	const oldest = await findOldest(waiting.guildId, kind);
	if (!oldest) return;

	const reviewChannelId = oldest.reviewChannelId ?? settings.webhook.channel_id;
	const url = oldest.reviewMessageId
		? `https://discord.com/channels/${waiting.guildId}/${reviewChannelId}/${oldest.reviewMessageId}`
		: null;
	const response = renderReminder(config, kind, waiting, oldest, url);

	if (response.status !== "ready") {
		if (response.status === "invalid")
			BotErrorManager.record({
				code: "invalid_response",
				guildId: config.id,
				operation: "Render a review reminder.",
				responseKey:
					kind === ReviewReminderKind.MessageReports
						? "message_report.reminder"
						: "ban_request.reminder"
			});

		return;
	}

	await client.executeWebhook(
		webhook.id,
		webhook.token,
		prepareReviewPost(response.body, reminder.mention_roles)
	);
}

/**
 * Claims a server's next reminder for a feature, so it goes once however many workers look, and
 * no sooner than the server allows. A reminder that then fails to post isn't retried until the
 * next one is due, so a broken webhook isn't tried every minute.
 *
 * @param guildId The server.
 * @param kind The feature.
 * @param repeatMs The shortest time between two reminders, in milliseconds.
 * @param now The current time, in milliseconds.
 * @returns Whether this worker claimed it.
 */
async function claimReminder(
	guildId: Snowflake,
	kind: ReviewReminderKind,
	repeatMs: number,
	now: number
): Promise<boolean> {
	const sentAt = new Date(now);
	const claimed = await database
		.insertInto("ReviewReminder")
		.values({ guild_id: guildId, kind, sent_at: sentAt })
		.onConflict(conflict =>
			conflict
				.columns(["guild_id", "kind"])
				.doUpdateSet({ sent_at: sentAt })
				.where("ReviewReminder.sent_at", "<=", new Date(now - repeatMs))
		)
		.returning("guild_id")
		.executeTakeFirst();

	return claimed !== undefined;
}

/**
 * Finds the item that has waited longest in a server.
 *
 * @param guildId The server.
 * @param kind The feature.
 * @returns The item, or null when nothing waits anymore.
 */
async function findOldest(
	guildId: Snowflake,
	kind: ReviewReminderKind
): Promise<OldestItem | null> {
	if (kind === ReviewReminderKind.MessageReports) {
		const report = await database
			.selectFrom("MessageReport")
			.select(["id", "author_id", "review_message_id", "review_channel_id"])
			.where("guild_id", "=", guildId)
			.where("status", "=", MessageReportStatus.Pending)
			.orderBy("reported_at", "asc")
			.limit(1)
			.executeTakeFirst();

		return report
			? {
					id: report.id,
					targetId: report.author_id,
					reviewMessageId: report.review_message_id,
					reviewChannelId: report.review_channel_id
				}
			: null;
	}

	const request = await database
		.selectFrom("BanRequest")
		.select(["id", "target_id", "review_message_id"])
		.where("guild_id", "=", guildId)
		.where("status", "=", BanRequestStatus.Pending)
		.orderBy("requested_at", "asc")
		.limit(1)
		.executeTakeFirst();

	return request
		? {
				id: request.id,
				targetId: request.target_id,
				reviewMessageId: request.review_message_id,
				reviewChannelId: null
			}
		: null;
}

/**
 * Renders a feature's reminder.
 *
 * @param config The server's settings.
 * @param kind The feature.
 * @param waiting What waits.
 * @param oldest The item that has waited longest.
 * @param url A link to its review message, when it has one.
 * @returns The rendered reminder.
 */
function renderReminder(
	config: GuildConfig,
	kind: ReviewReminderKind,
	waiting: WaitingItems,
	oldest: OldestItem,
	url: string | null
): ResponseRenderResult {
	const timestamp = Math.floor(waiting.oldestAt.getTime() / 1_000);
	const roles =
		kind === ReviewReminderKind.MessageReports
			? config.data.message_reports.reminder.mention_roles
			: config.data.ban_requests.reminder.mention_roles;
	const mentions = roles.map(roleId => `<@&${roleId}>`).join(" ") || null;

	return kind === ReviewReminderKind.MessageReports
		? config.render("message_report.reminder", {
				message_report_pending_count: waiting.count,
				message_report_oldest_id: oldest.id,
				message_report_oldest_timestamp: timestamp,
				message_report_oldest_url: url,
				message_report_oldest_target_id: oldest.targetId,
				message_report_reminder_role_mentions: mentions
			})
		: config.render("ban_request.reminder", {
				ban_request_pending_count: waiting.count,
				ban_request_oldest_id: oldest.id,
				ban_request_oldest_timestamp: timestamp,
				ban_request_oldest_url: url,
				ban_request_oldest_target_id: oldest.targetId,
				ban_request_reminder_role_mentions: mentions
			});
}
