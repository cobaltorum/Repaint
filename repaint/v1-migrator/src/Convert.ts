import {
	BuiltInCommandDefinitions,
	GuildConfigSchema,
	type RawGuildConfig,
	V1_COMMANDS
} from "@repaint/config";
import { validateRegex } from "@repaint/utils";
import { z } from "zod";

/** Repaint's commands that stay on in a server from Rhenium, though Rhenium didn't have them. */
const KEPT_COMMANDS: ReadonlySet<string> = new Set(["help"]);

const DiscordId = /^\d{17,20}$/;

const RoleList = z.array(z.string()).default([]);

const ChannelScopes = z
	.array(z.object({ channel_id: z.string(), type: z.union([z.literal(0), z.literal(1)]) }))
	.default([]);

const QuickActionSchema = z.object({
	enabled: z.boolean().default(true),
	channel_scoping: ChannelScopes
});

const WebhookShape = {
	enabled: z.boolean().default(true),
	webhook_url: z.string().nullish(),
	webhook_channel: z.string().nullish()
};

/**
 * The parts of Rhenium's server settings that move to Repaint, with Rhenium's own defaults.
 */
const RheniumConfigSchema = z.object({
	message_reports: z.object({
		...WebhookShape,
		auto_disregard_after: z.string().default("0"),
		delete_submission_on_handle: z.boolean().default(true),
		immune_roles: RoleList,
		notify_roles: RoleList,
		blacklisted_users: RoleList,
		placeholder_reason: z.string().nullish(),
		enforce_member_in_guild: z.boolean().default(true),
		enforce_report_reason: z.boolean().default(true)
	}),
	ban_requests: z.object({
		...WebhookShape,
		automatically_timeout: z.boolean().default(false),
		enforce_submission_reason: z.boolean().default(true),
		enforce_deny_reason: z.boolean().default(true),
		immune_roles: RoleList,
		notify_roles: RoleList,
		notify_target: z.boolean().default(true),
		disable_reason_field: z.boolean().default(false),
		additional_info: z.string().nullish(),
		delete_message_seconds: z.number().nullish()
	}),
	highlights: z.object({
		enabled: z.boolean().default(true),
		max_patterns: z.number().default(15)
	}),
	quick_mutes: QuickActionSchema.extend({ purge_limit: z.number().default(100) }),
	quick_purges: QuickActionSchema.extend({ max_limit: z.number().default(100) }),
	logging_webhooks: z
		.array(z.object({ url: z.string(), channel_id: z.string(), events: z.array(z.string()) }))
		.default([]),
	permission_scopes: z
		.array(z.object({ role_id: z.string(), allowed_permissions: z.array(z.string()) }))
		.default([])
});

/**
 * A server's settings in Repaint's shape, and what Repaint couldn't keep.
 */
export interface ConvertedConfig {
	readonly config: RawGuildConfig;

	/** The roles whose members Rhenium sent highlights to. Repaint has no such setting. */
	readonly highlightRoles: readonly string[];

	/** Settings that changed or were left out, in plain words. None holds a webhook's address. */
	readonly notes: readonly string[];
}

/**
 * Converts a server's Rhenium settings to Repaint's, keeping it working as it did. Features Rhenium
 * didn't have stay off.
 *
 * @param stored The settings as Rhenium stored them, or undefined when it had none.
 * @returns The converted settings.
 * @throws When the result isn't valid in Repaint.
 */
export function convertConfig(stored: unknown): ConvertedConfig {
	const notes: string[] = [];
	const empty = {
		message_reports: {},
		ban_requests: {},
		highlights: {},
		quick_mutes: {},
		quick_purges: {}
	};
	const parsed = RheniumConfigSchema.safeParse(stored ?? empty);

	if (!parsed.success)
		// Rhenium ran such a server on its defaults too.
		notes.push("Its saved settings weren't valid in Rhenium, so it gets Rhenium's defaults.");

	const old = parsed.success ? parsed.data : RheniumConfigSchema.parse(empty);
	const { message_reports: reports, ban_requests: requests } = old;

	const rolesWith = (permission: string): string[] => [
		...new Set(
			old.permission_scopes
				.filter(scope => scope.allowed_permissions.includes(permission))
				.map(scope => scope.role_id)
				.filter(isDiscordId)
		)
	];

	const reviewWebhook = (feature: typeof reports | typeof requests, name: string) => {
		if (!feature.webhook_url) return null;
		if (feature.webhook_channel && isDiscordId(feature.webhook_channel))
			return { url: feature.webhook_url, channel_id: feature.webhook_channel };

		notes.push(`${name} were turned off, because Rhenium didn't store their channel.`);
		return null;
	};

	const logWebhook = (event: string) => {
		const matching = old.logging_webhooks.filter(
			webhook => webhook.events.includes(event) && isDiscordId(webhook.channel_id)
		);

		if (matching.length > 1)
			notes.push(`${event} was logged in ${matching.length} channels. Only one is kept.`);

		const [first] = matching;
		return first ? { url: first.url, channel_id: first.channel_id } : null;
	};

	const reportWebhook = reviewWebhook(reports, "Message reports");
	const requestWebhook = reviewWebhook(requests, "Ban requests");
	const muteLog = logWebhook("QuickMuteExecuted");
	const purgeLog = logWebhook("QuickPurgeExecuted");
	const muteResults = logWebhook("QuickMuteResult");
	const purgeResults = logWebhook("QuickPurgeResult");
	// Rhenium only ran a quick action when both of its events were logged somewhere.
	const canMute = old.quick_mutes.enabled && muteLog !== null && muteResults !== null;
	const canPurge = old.quick_purges.enabled && purgeLog !== null && purgeResults !== null;
	const actionLog = canMute ? muteLog : purgeLog;
	const resultLog = canMute ? muteResults : purgeResults;

	if (
		canMute &&
		canPurge &&
		(muteLog.channel_id !== purgeLog.channel_id ||
			muteResults.channel_id !== purgeResults.channel_id)
	)
		notes.push("Quick purges are logged where quick mutes are, because both share one log.");

	for (const event of ["MessageReportReviewed", "BanRequestReviewed", "BanRequestResult"])
		if (old.logging_webhooks.some(webhook => webhook.events.includes(event)))
			notes.push(`${event} isn't logged in a channel of its own anymore.`);

	if (requests.additional_info || requests.disable_reason_field)
		notes.push("The extra text and hidden reason in ban messages weren't moved.");

	if (requests.notify_roles.includes("here"))
		notes.push(
			"New ban requests don't ping @here anymore. Repaint only does that for reports."
		);

	const expiration = Number(reports.auto_disregard_after);
	const highlightRoles = rolesWith("UseHighlights");

	const overrides = Object.fromEntries(
		BuiltInCommandDefinitions.filter(
			command =>
				!command.isOffByDefault &&
				!V1_COMMANDS.has(command.name) &&
				!KEPT_COMMANDS.has(command.name)
		).map(command => [command.name, { enabled: false }])
	);

	const config = GuildConfigSchema.parse({
		message_reports: {
			enabled: reports.enabled && reportWebhook !== null,
			webhook: reportWebhook,
			enforce_report_reason: reports.enforce_report_reason,
			default_reason: reports.placeholder_reason?.trim() || null,
			enforce_member_in_guild: reports.enforce_member_in_guild,
			delete_submission_on_review: reports.delete_submission_on_handle,
			auto_disregard_after: expiration > 0 ? `${expiration}ms` : null,
			immune_roles: reports.immune_roles.filter(isDiscordId),
			notify_roles: reports.notify_roles.filter(isNotifiable),
			blacklisted_users: [...new Set(reports.blacklisted_users.filter(isDiscordId))],
			reviewer_roles: rolesWith("ReviewMessageReports")
		},
		ban_requests: {
			enabled: requests.enabled && requestWebhook !== null,
			webhook: requestWebhook,
			automatically_timeout: requests.automatically_timeout,
			enforce_submission_reason: requests.enforce_submission_reason,
			enforce_deny_reason: requests.enforce_deny_reason,
			notify_target: requests.notify_target,
			immune_roles: requests.immune_roles.filter(isDiscordId),
			notify_roles: requests.notify_roles.filter(isDiscordId),
			reviewer_roles: rolesWith("ReviewBanRequests"),
			delete_message_seconds: requests.delete_message_seconds ?? null
		},
		highlights: {
			// Rhenium only sent them to members with one of these roles.
			enabled: old.highlights.enabled && highlightRoles.length > 0,
			max_patterns: old.highlights.max_patterns
		},
		quick_actions: {
			mutes: {
				enabled: canMute,
				purge_limit: old.quick_mutes.purge_limit,
				allowed_roles: rolesWith("UseQuickMute"),
				channel_scopes: convertScopes(old.quick_mutes.channel_scoping)
			},
			purges: {
				enabled: canPurge,
				maximum: old.quick_purges.max_limit,
				allowed_roles: rolesWith("UseQuickPurge"),
				channel_scopes: convertScopes(old.quick_purges.channel_scoping)
			}
		},
		logging: {
			quick_actions: { webhook: actionLog },
			quick_action_results: { webhook: resultLog }
		},
		// Rhenium only had slash commands, and only who ran one saw its reply.
		commands: { prefixes: [], disable_mention_prefix: true, ephemeral: true, overrides }
	});

	return { config, highlightRoles, notes };
}

/**
 * Converts a member's highlight pattern, keeping what it matches: Rhenium matched a single word
 * only as a whole word, and read `*` as any text.
 *
 * @param pattern The pattern as Rhenium stored it.
 * @returns The pattern, or null when Repaint can't read it.
 */
export function convertPattern(pattern: string): string | null {
	const anything = pattern.replaceAll("*", "(?:.|\\n|\\r)*");
	const converted = /^[\w*]+$/.test(pattern) ? `\\b(?:${anything})\\b` : anything;

	try {
		validateRegex(converted, { caseInsensitive: true });
		return converted;
	} catch {
		return null;
	}
}

/**
 * Converts channel scopes, keeping the first when a channel is listed twice.
 */
function convertScopes(
	scopes: z.infer<typeof ChannelScopes>
): { channel_id: string; type: "Include" | "Exclude" }[] {
	const byChannel = new Map<string, "Include" | "Exclude">();

	for (const scope of scopes)
		if (isDiscordId(scope.channel_id) && !byChannel.has(scope.channel_id))
			byChannel.set(scope.channel_id, scope.type === 0 ? "Include" : "Exclude");

	return Array.from(byChannel, ([channel_id, type]) => ({ channel_id, type }));
}

/**
 * Whether a stored value is a Discord ID.
 */
function isDiscordId(value: string): boolean {
	return DiscordId.test(value);
}

/**
 * Whether a stored value can be pinged: a role, or everyone who's online.
 */
function isNotifiable(value: string): boolean {
	return value === "here" || isDiscordId(value);
}
