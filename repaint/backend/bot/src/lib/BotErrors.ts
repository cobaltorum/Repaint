import { createHash } from "node:crypto";
import { DiscordAPIError, HTTPError } from "@discordjs/rest";
import { sql } from "kysely";
import { NewBotError } from "@repaint/database";
import {
	rpcRequestDeleteErrors,
	rpcRequestErrorLog,
	DashboardBotErrors
} from "@repaint/dashboard-contracts";
import { TIERS, tierLimit } from "@repaint/config";
import { z, ZodError } from "zod";
import { RequestOutput, ResponseInput } from "@repaint/rpc";
import { database, log } from "@root/Runtime.js";
import { env } from "@root/Env.js";
import { captureError } from "@lib/Utils.js";
import { TierManager } from "@lib/Tiers.js";
import { DashboardContext, DashboardError } from "@lib/Dashboard.js";

/**
 * An explained operational failure, safe to show to a server administrator.
 */
export interface BotErrorExplanation {
	/**
	 * Discord's numeric error code or a known configuration failure identifier.
	 */
	code: string;

	/**
	 * The short explanation shown in the error list.
	 */
	title: string;

	/**
	 * The cause of the failure.
	 */
	description: string;

	/**
	 * Steps that can resolve the problem.
	 */
	solution: string;
}

/**
 * Known failures whose cause can be explained without exposing Discord's request body.
 */
const explanations: Record<string, readonly [string, string, string]> = {
	transcript_limit: [
		"Transcript could not be generated",
		"The captured messages exceeded the transcript size limit, or this worker was already generating its maximum number of transcripts. The message deletion or moderation action still completed.",
		"Use smaller batches for future purges involving very large messages, and avoid starting many exports at once. Do not repeat the moderation action just to recreate its log. A transcript cannot reconstruct messages that were never captured."
	],
	automod_work_limit: [
		"Automod inspection reached its safety limit",
		"A trigger in this rule exceeded its matching work budget. Unconfirmed conditions were skipped; conclusively matched rules continued to run.",
		"Review complex regexes and overlapping word lists. Prefer Words with WholeWord for literal lists, and simplify large repetitions or split expressions into smaller rules. Unicode boundaries remain supported, but matching has a shared work budget."
	],
	automod_capacity: [
		"Automod inspection was overloaded or expired",
		"This message could not be inspected before its deadline, or its guild reached the queue limit. This was not a clean no-match result.",
		"Review expensive rules and traffic bursts. If this affects multiple servers, increase inspection workers within the host's CPU capacity and monitor queue usage."
	],
	automod_configuration: [
		"Automod configuration could not be loaded",
		"The saved configuration was rejected by the automod service. Inspection could not start for this configuration.",
		"Open automod settings and save the configuration again to see validation details. Reduce expanded regex repetitions and check the current program-size limits."
	],
	"50013": [
		"Missing permissions",
		"Discord refused the action because Repaint does not have the required permissions or role hierarchy.",
		"Check Repaint's permissions in this server and channel. For moderation and role changes, place Repaint's highest role above the target's roles. Administrators and the server owner cannot be timed out."
	],
	"50001": [
		"Access denied",
		"Repaint can no longer access the requested Discord resource.",
		"Check channel access, permission overrides, and whether Repaint is still in the server."
	],
	"10015": [
		"Webhook no longer exists",
		"The configured webhook was deleted or is no longer available.",
		"Clear the feature's webhook setting and save, then select the destination channel again to create a replacement."
	],
	"50027": [
		"Webhook token is invalid",
		"Discord no longer accepts the configured webhook credentials.",
		"Clear the feature's webhook setting and save, then select the destination channel again to create a replacement."
	],
	"10003": [
		"Channel no longer exists",
		"The channel configured for this action could not be found.",
		"Choose an existing channel in the feature's settings."
	],
	"10004": [
		"Server unavailable",
		"Discord could not find the server for this action.",
		"Check that Repaint is still a member of this server and try again."
	],
	"10007": [
		"Member no longer in the server",
		"The target member left the server before the action could complete.",
		"Check that the member is still in the server before retrying the action."
	],
	"10008": [
		"Message no longer exists",
		"The message was deleted before Repaint could update or remove it.",
		"No action is needed if the message was already removed. If this is a review message, submit a new report or request."
	],
	"10011": [
		"Role no longer exists",
		"A role used by this action could not be found.",
		"Remove the missing role from the feature's settings or select a replacement."
	],
	"10013": [
		"User unavailable",
		"Discord could not find the target user.",
		"Check the user ID and retry if the account is still available."
	],
	"10026": [
		"User is not banned",
		"The ban was removed before Repaint could undo it.",
		"No further action is needed if the user has already been unbanned."
	],
	"50007": [
		"Direct message could not be delivered",
		"Discord did not allow Repaint to send this user a direct message.",
		"The user may have disabled server DMs, blocked Repaint, or no longer share a server with it. The moderation action can still succeed without its notification."
	],
	"50083": [
		"Thread is archived",
		"Repaint cannot send this message while the thread is archived.",
		"Unarchive the thread or select another destination channel."
	],
	storage_full: [
		"Storage is full",
		"One of this server's storage quotas is full, so Repaint has stopped storing new data there. When cached messages are full, deleted and edited message logs, message search, purges, quick actions, reports, and transcripts stop working for new messages.",
		"Turn on automatic cleanup for this store in General Settings, lower how long items are kept, or upgrade to Palette for more storage."
	],
	detection_storage_low: [
		"AI Auto Moderation storage is nearly full",
		"New signals are being saved without their flagged messages to keep room, so cases show them as not checked. Flows keep working until storage is full.",
		"Keep cleanup on for AI Auto Moderation in Plan & Storage, review open cases so closed ones can be removed, or upgrade to Palette for more storage."
	],
	detection_avatar_check: [
		"Some avatars aren't compared",
		"Avatars are compared with banned members', but one couldn't be, because the media service didn't answer or too many were waiting. Names are still compared.",
		"If this keeps happening outside a raid, ask whoever runs this Repaint instance to check its media service."
	],
	plugin_key_dead: [
		"A plugin app is using a key that no longer works",
		"A key that was revoked, or expired after being rotated, is still being sent to the Plugin API. Its calls are refused.",
		"Give the app a current key from the Plugins page, or remove the old one from wherever it's set."
	],
	plugin_webhook_failing: [
		"A plugin app isn't getting its notices",
		"Repaint couldn't deliver word of case changes to a plugin app's address. It tries again for about a day, then drops what it couldn't send.",
		"Check the address and that the app is running, on the Plugins page. The app can read the cases it missed through the Plugin API."
	],
	plugin_rate_limited: [
		"A plugin app reached its request limit",
		"A plugin app sent more requests in a minute than its key or this server's plan allows, so some were refused. The app can send them again.",
		"Have the app send fewer, larger batches, raise the key's limit on the Plugins page, or upgrade to Palette for more requests."
	],
	detection_account_fingerprints: [
		"Account fingerprints are full",
		"This server reads members' profiles, but keeps as many fingerprints as its plan allows, so changes by members without one aren't noticed. New members are still read.",
		"Switch off profile surfaces you no longer need, or upgrade to Palette."
	],
	detection_account_links: [
		"Linked accounts couldn't be kept",
		"An alt pattern matched, but this server keeps as many linked accounts as its plan allows, or AI Auto Moderation storage is full, so the accounts weren't linked.",
		"Remove links you no longer need from case pages, remove a pattern's links, free AI Auto Moderation storage, or upgrade to Palette."
	],
	detection_route_target: [
		"A flow routes nowhere",
		"A flow tried to move a signal or case to a flow that's off or past your plan's flow limit, so it stayed where it was.",
		"Turn the target flow on, remove the Route step, or upgrade to Palette for more flows."
	],
	detection_alert_channel: [
		"AI Auto Moderation alerts are paused",
		"Repaint can't post case alerts in the alert channel right now, and media isn't scanned until it can, since only that channel may show it. Cases are still recorded, and alerts resume with a count of what was missed once the channel works again.",
		"Make sure the alert channel is age-restricted and that Repaint's webhook is still there, or choose the alert channel again in Auto Moderation > AI Auto Moderation."
	],
	detection_automod_rules: [
		"Filter bypass can't read AutoMod rules",
		"Repaint couldn't read this server's Discord AutoMod rules, so messages weren't checked against their blocked terms.",
		"Give Repaint the Manage Server permission, or turn off AutoMod keyword rules under Filter bypass in Auto Moderation > AI Auto Moderation."
	],
	detection_blocked_terms: [
		"Some blocked terms aren't checked",
		"This server has more blocked terms than fit in one Filter bypass check, so some are left out.",
		"Use fewer or shorter terms in Filter bypass's dictionaries or AutoMod's keyword lists, or turn off AutoMod keyword rules under Filter bypass."
	],
	detection_queue_full: [
		"Case queue is full",
		"This server reached its open case limit, so a flow applied its rule for a full queue: it refused the new case, expired its oldest one, or acted on the new one without review.",
		"Review open cases, let flows act on more of them automatically, or upgrade to Palette for more open cases. Signals are still recorded."
	],
	storage_cleanup_recent: [
		"Cleanup removed recent messages",
		"A storage cleanup removed cached messages less than a day old to stay under this server's quota. Deleted and edited message logs, message search, purges, quick actions, reports, and transcripts can't use those messages anymore.",
		'Raise the cleanup rule\'s target, turn off "Delete newer items if needed", or upgrade to Palette for more message storage.'
	],
	invalid_configuration: [
		"Saved configuration is invalid",
		"The saved server settings did not pass validation. Repaint is using the default settings until they are corrected.",
		"Review and save this server's settings again. If the dashboard cannot load the configuration, ask the bot operator to check the stored guild configuration against the current schema."
	],
	invalid_response: [
		"Response could not be rendered",
		"The configured response did not produce a valid Discord message.",
		"Check this response's template, conditional blocks, and Discord message limits. An intentionally empty or disabled response does not create this error."
	],
	response_shortened: [
		"Response was shortened to send",
		"A value in this response was longer than Discord allows, so Repaint cut it short and added how many characters were left out.",
		"Add a length to that variable in the response, such as ${message_content|truncate:512}, to choose where it's cut."
	],
	review_response_format: [
		"A response couldn't replace a card",
		"The message was sent as a Components V2 card, and this server's response for its next state is a classic message. Discord can't turn a card back into one, so Repaint sent the default instead.",
		"Make that response a Components V2 message in the response editor, or reset it to the default."
	],
	audit_log_unreadable: [
		"Repaint can't read the audit log",
		"Repaint couldn't tell who deleted a reported message, because it doesn't have the View Audit Log permission. The report says an unknown source deleted it, and deletion rules for moderators and bots can't apply.",
		"Give Repaint the View Audit Log permission."
	],
	invalid_webhook: [
		"Webhook is not configured correctly",
		"The saved webhook URL could not be read.",
		"Clear the feature's webhook setting and save, then select the destination channel again to create a replacement."
	],
	role_configuration: [
		"Role action cannot be applied",
		"A configured role or target is outside Repaint's allowed role hierarchy, is managed by Discord, or is no longer available.",
		"Check Manage Roles, move Repaint's highest role above the target and configured roles, and remove managed or missing roles from the action."
	],
	channel_configuration: [
		"Channel belongs to another server",
		"The configured message destination does not belong to this server.",
		"Choose a channel from this server in the action's settings."
	],
	discord_unavailable: [
		"Discord is temporarily unavailable",
		"Discord could not complete the request because of a temporary service or connection failure.",
		"Try the action again later. If it keeps happening, check Discord's service status."
	],
	rate_limited: [
		"Discord rate limit reached",
		"Discord could not complete the request after rate-limit handling.",
		"Wait before retrying. Reduce repeated actions if this continues."
	]
};

export class BotOperationError extends Error {
	/**
	 * The known configuration failure code.
	 */
	public readonly code: "role_configuration" | "channel_configuration";

	/**
	 * Marks an explicitly checked configuration failure without hiding programming errors.
	 *
	 * @param code The known failure being reported.
	 */
	public constructor(code: BotOperationError["code"]) {
		super(explanations[code]![0]);
		this.code = code;
	}
}

/**
 * Explains a known failure. Unknown exceptions and malformed API requests remain application errors.
 *
 * @param error The thrown value to classify.
 * @returns A safe explanation, or null when the failure needs application diagnostics.
 */
export function explainBotError(error: unknown): BotErrorExplanation | null {
	if (error instanceof BotOperationError) return explainBotErrorCode(error.code);
	if (error instanceof DiscordAPIError) {
		const known = explainBotErrorCode(String(error.code));
		if (known) return known;
		if (error.status >= 500) return explainBotErrorCode("discord_unavailable");
		if (error.status === 429) return explainBotErrorCode("rate_limited");
	}

	if (error instanceof HTTPError && error.status >= 500)
		return explainBotErrorCode("discord_unavailable");

	return null;
}

/**
 * Resolves a documented failure without copying exception messages or payloads.
 *
 * @param code The known Discord or configuration error code.
 * @returns Its explanation, or null when the code is unknown.
 */
export function explainBotErrorCode(code: string): BotErrorExplanation | null {
	const entry = Object.hasOwn(explanations, code) ? explanations[code] : undefined;
	return entry ? { code, title: entry[0], description: entry[1], solution: entry[2] } : null;
}

/**
 * The affected guild and optional identifiers attached to an operational failure.
 */
export interface BotErrorContext {
	/**
	 * The guild permitted to view this failure.
	 */
	guildId: string;

	/**
	 * A developer-supplied name for the attempted operation.
	 */
	operation: string;

	/**
	 * The affected channel, when known.
	 */
	channelId?: string;

	/**
	 * The affected user or member, when known.
	 */
	targetId?: string;

	/**
	 * The response that failed to render or send.
	 */
	responseKey?: string;

	/**
	 * The automod rule that triggered the operation.
	 */
	ruleId?: string;
}

/**
 * Validates a pagination cursor before it reaches a database predicate.
 */
const Cursor = z.object({ at: z.iso.datetime(), id: z.string().regex(/^[a-f0-9]{32}$/) });

export class BotErrorManager {
	/**
	 * Coalesces repeated failures before each bounded database write.
	 */
	private static readonly _pending = new Map<string, NewBotError>();

	/**
	 * The write already in progress, shared with shutdown and dashboard reads.
	 */
	private static _writing: Promise<void> | null = null;

	/**
	 * The next scheduled write, keeping persistence outside command response latency.
	 */
	private static _timer: ReturnType<typeof setTimeout> | null = null;

	/**
	 * Prevents an unavailable error store from flooding application diagnostics.
	 */
	private static _nextStorageError = 0;

	/**
	 * Preserves an explained failure without logging it to the console by default.
	 *
	 * @param data The safe explanation and the operation's guild context.
	 * @returns The stable identifier grouping this failure for the current UTC day.
	 */
	public static record(data: BotErrorContext & Pick<BotErrorExplanation, "code">): string {
		const explanation = explainBotErrorCode(data.code);
		if (!explanation) throw new TypeError(`Unknown bot error code: ${data.code}`);

		const now = new Date();
		const operation = data.operation.replace(/https?:\/\/\S+/gi, "[URL]").slice(0, 300);
		const channelId = this._snowflake(data.channelId);
		const targetId = this._snowflake(data.targetId);
		const responseKey =
			data.responseKey?.replace(/[^a-zA-Z0-9_.:-]/g, "").slice(0, 128) ?? null;
		const ruleId = data.ruleId?.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) ?? null;
		const id = createHash("sha256")
			.update(
				JSON.stringify([
					data.guildId,
					operation,
					data.code,
					channelId,
					targetId,
					responseKey,
					ruleId,
					now.toISOString().slice(0, 10)
				])
			)
			.digest("hex")
			.slice(0, 32);
		const previous = this._pending.get(id);

		if (!previous && this._pending.size >= 1_000) {
			this._storageFailure(new Error("The bot error persistence buffer is full."));
			return id;
		}

		this._pending.set(id, {
			id,
			guild_id: data.guildId,
			title: explanation.title,
			description: explanation.description,
			solution: explanation.solution,
			operation,
			code: data.code,
			channel_id: channelId,
			target_id: targetId,
			response_key: responseKey,
			rule_id: ruleId,
			occurrences: Number(previous?.occurrences ?? 0) + 1,
			first_seen_at: previous?.first_seen_at ?? now,
			last_seen_at: now
		});

		if (env.BOT_ERRORS_LOG_TO_CONSOLE)
			log.warn(
				{ botErrorId: id, guildId: data.guildId, code: data.code, operation },
				explanation.title
			);

		this._schedule();
		return id;
	}

	/**
	 * Flushes accepted errors in bounded batches, preserving them for a later retry on failure.
	 */
	public static async flush(): Promise<void> {
		if (this._timer) clearTimeout(this._timer);

		this._timer = null;
		if (this._writing) return this._writing;

		this._writing = this._flush();
		try {
			await this._writing;
		} finally {
			this._writing = null;
		}
	}

	/**
	 * Lists a bounded page for exactly one authorized guild.
	 *
	 * @param data The guild, its tier's retention, and an optional cursor for older entries.
	 * @returns Explained failures with an opaque cursor for the next page.
	 */
	public static async list(data: {
		/**
		 * The guild whose history is being requested.
		 */
		guildId: string;

		/**
		 * How many days of history the guild's tier keeps.
		 */
		retentionDays: number;

		/**
		 * The previous page's opaque pagination cursor.
		 */
		cursor?: string;
	}): Promise<DashboardBotErrors> {
		const cursor = data.cursor
			? Cursor.parse(JSON.parse(Buffer.from(data.cursor, "base64url").toString("utf8")))
			: null;

		await this.flush();
		let query = database
			.selectFrom("BotError")
			.selectAll()
			.where("guild_id", "=", data.guildId)
			.where("last_seen_at", ">", new Date(Date.now() - data.retentionDays * 86_400_000));

		if (cursor) {
			query = query.where(eb =>
				eb.or([
					eb("last_seen_at", "<", new Date(cursor.at)),
					eb.and([
						eb("last_seen_at", "=", new Date(cursor.at)),
						eb("id", "<", cursor.id)
					])
				])
			);
		}

		const rows = await query
			.orderBy("last_seen_at", "desc")
			.orderBy("id", "desc")
			.limit(51)
			.execute();
		const entries = rows.slice(0, 50).map(row => ({
			id: row.id,
			title: row.title,
			description: row.description,
			solution: row.solution,
			operation: row.operation,
			code: row.code,
			channelId: row.channel_id,
			targetId: row.target_id,
			responseKey: row.response_key,
			ruleId: row.rule_id,
			occurrences: row.occurrences,
			firstSeenAt: row.first_seen_at.toISOString(),
			lastSeenAt: row.last_seen_at.toISOString()
		}));
		const last = entries.at(-1);
		return {
			entries,
			nextCursor:
				rows.length > 50 && last
					? Buffer.from(
							JSON.stringify({ at: last.lastSeenAt, id: last.id })
						).toString("base64url")
					: null
		};
	}

	/**
	 * Deletes a guild's entries, such as errors that have been fixed. An error that happens again
	 * is recorded again.
	 *
	 * @param guildId The guild whose entries are deleted.
	 * @param ids The entries to delete, or null to delete every entry.
	 * @returns How many entries were deleted.
	 */
	public static async delete(guildId: string, ids: readonly string[] | null): Promise<number> {
		// Writes buffered errors first, so a pending write can't bring a deleted one back.
		await this.flush();

		const result = await database
			.deleteFrom("BotError")
			.where("guild_id", "=", guildId)
			.$if(ids !== null, query => query.where("id", "in", ids!))
			.executeTakeFirst();

		return Number(result.numDeletedRows);
	}

	/**
	 * Removes a bounded batch of entries older than each guild's tier keeps.
	 *
	 * @remarks Each tier gets one pass: entries older than its retention are removed, except in
	 * guilds on a higher tier. The highest tier's pass covers every guild.
	 */
	public static async cleanup(): Promise<void> {
		for (const tier of TIERS) {
			const cutoff = new Date(
				Date.now() - tierLimit("error_log_retention_days", tier.id) * 86_400_000
			);
			const isHighest = tier.id === TIERS[TIERS.length - 1]!.id;

			await database
				.deleteFrom("BotError")
				.where(
					"id",
					"in",
					database
						.selectFrom("BotError")
						.select("id")
						.where("last_seen_at", "<=", cutoff)
						.$if(!isHighest, query =>
							query.where(
								"guild_id",
								"not in",
								TierManager.guildsAbove(tier.id)
							)
						)
						.limit(1_000)
				)
				.execute();
		}
	}

	/**
	 * Writes daily groups atomically so multiple workers cannot lose occurrence counts.
	 */
	private static async _flush(): Promise<void> {
		let remaining = this._pending.size;
		while (remaining > 0 && this._pending.size) {
			const batch = [...this._pending.values()].slice(0, Math.min(100, remaining));

			remaining -= batch.length;
			for (const entry of batch) this._pending.delete(entry.id);

			try {
				await database
					.insertInto("BotError")
					.values(batch)
					.onConflict(conflict =>
						conflict.column("id").doUpdateSet({
							occurrences: sql<number>`"BotError"."occurrences" + excluded.occurrences`,
							first_seen_at: sql<Date>`least("BotError"."first_seen_at", excluded.first_seen_at)`,
							last_seen_at: sql<Date>`greatest("BotError"."last_seen_at", excluded.last_seen_at)`
						})
					)
					.execute();
			} catch (error) {
				for (const entry of batch) {
					const next = this._pending.get(entry.id);

					this._pending.set(entry.id, {
						...entry,
						occurrences:
							Number(entry.occurrences) + Number(next?.occurrences ?? 0),
						last_seen_at: next?.last_seen_at ?? entry.last_seen_at
					});
				}

				this._storageFailure(error);
				this._schedule(5_000);
				return;
			}
		}

		if (this._pending.size) this._schedule();
	}

	/**
	 * Schedules one non-blocking flush instead of a database query for every occurrence.
	 *
	 * @param delay The batching or retry delay in milliseconds.
	 */
	private static _schedule(delay = 250): void {
		this._timer ??= setTimeout(() => {
			this._timer = null;
			void this.flush();
		}, delay).unref();
	}

	/**
	 * Keeps only actual Discord IDs in persisted resource context.
	 *
	 * @param value The optional resource identifier.
	 * @returns A validated snowflake or null.
	 */
	private static _snowflake(value?: string): string | null {
		return value && /^\d{17,20}$/.test(value) ? value : null;
	}

	/**
	 * Reports persistence failures as real application errors, without recursively recording them.
	 *
	 * @param error The failed write or exhausted buffer.
	 */
	private static _storageFailure(error: unknown): void {
		if (Date.now() < this._nextStorageError) return;

		this._nextStorageError = Date.now() + 30_000;
		captureError(error, "Could not preserve bot error history.", { component: "bot-errors" });
	}
}

/**
 * Reads one page of the guild's error log.
 *
 * @param context The authorized guild and its configuration.
 * @param request The page's cursor, if any.
 * @returns The page.
 * @throws DashboardError when the cursor is invalid.
 */
export async function getErrorLog(
	context: DashboardContext,
	request: RequestOutput<typeof rpcRequestErrorLog>
): Promise<ResponseInput<typeof rpcRequestErrorLog>> {
	try {
		return await BotErrorManager.list({
			guildId: context.guild.id,
			retentionDays: context.config.limit("error_log_retention_days"),
			cursor: request.cursor
		});
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof ZodError)
			throw new DashboardError("Invalid error history cursor.");
		throw error;
	}
}

/**
 * Deletes entries from the guild's error log.
 *
 * @param context The authorized guild and its configuration.
 * @param request The entries to delete, or null for every entry.
 * @returns How many entries were deleted.
 */
export async function deleteErrors(
	context: DashboardContext,
	request: RequestOutput<typeof rpcRequestDeleteErrors>
): Promise<ResponseInput<typeof rpcRequestDeleteErrors>> {
	return { deleted: await BotErrorManager.delete(context.guild.id, request.ids) };
}
