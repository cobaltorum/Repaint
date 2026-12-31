/** Settings that use every option, which record.ts checks as they are and damaged. */

const id = (number: number) => `4000000000000000${String(number).padStart(2, "0")}`;
const webhook = (number: number) => ({
	url: `https://discord.com/api/webhooks/${number}/token`,
	channel_id: id(number)
});
const message = {
	content: "${target_mention} got ${infraction_action} for ${infraction_reason}",
	embeds: [{ title: "Case ${infraction_id}", color: 5_793_266 }]
};
const post = {
	type: "CreateMessage",
	template: message,
	channel_id: id(1),
	reference_id: null,
	delete_after_ms: 30_000
};
const infraction = { reason: "Spam", notify_target: true };
const infractions = {
	type: "CreateInfractions",
	warn: { ...infraction, duration: "7d" },
	mute: { ...infraction, duration: "1h" },
	ban: { ...infraction, duration: null, delete_message_seconds: 3_600 }
};
const ignored = { ignored_channels: [id(1)], ignored_users: [id(2)], ignored_roles: [id(3)] };
const disguises = { confusables: true, hidden_characters: true, leetspeak: false, spaced_letters: true };
const reminder = { enabled: true, after_ms: 600_000, repeat_ms: 3_600_000, mention_roles: [id(1)] };
const scope = { include_roles: [id(1)], exclude_roles: [], include_users: [id(2)], exclude_users: [id(3)] };
const words = { type: "Words", word_dictionaries: ["bad-words"], match: "WholeWord", case_sensitive: true, normalize: false, ...disguises };
const regex = { type: "Regex", pattern_dictionaries: ["patterns"], case_sensitive: true, normalize: true, ...disguises };
const access = {
	enabled: true,
	allowed_roles: [id(1)],
	channel_scopes: [{ channel_id: id(1), type: "Include" }, { channel_id: id(2), type: "Exclude" }],
	require_discord_permissions: true
};

export const examples: Record<string, Record<string, unknown>> = {
	guild: {
		logging: {
			automod: { webhooks: [webhook(1), webhook(2)] },
			infractions: { webhooks: [webhook(1)], ...ignored },
			evidence: { webhooks: [], always_send: true },
			quick_mutes: { webhooks: [webhook(3)], ...ignored },
			messages: { webhooks: [webhook(4)], events: ["Delete"], ignore_bots: true, ...ignored },
			members: { events: ["Join", "Leave"], ignore_bots: false, ...ignored },
			channels: { events: ["Create"], ...ignored },
			reports: { webhooks: [webhook(5)] },
			roles: { events: [], ...ignored }
		},
		transcripts: { enabled: false, retention_days: 30 },
		dashboard: {
			users: [id(1)], roles: [id(2)], moderation_users: [id(3), id(4)], moderation_roles: [id(5)],
			require_editor_permissions: false
		},
		automod: {
			enabled: true,
			messages: [
				{ id: "notice", template: { content: "${target_mention}, stop." } },
				{ id: "alert", template: { embeds: [{ title: "Rule ${rule_name}" }] } }
			],
			rules: [
				{
					id: "spam", name: "Spam", enabled: true, priority: 5, match: "All", stop_processing: false,
					affects_webhooks: true, affects_administrators: true, cooldown_ms: 1_000,
					scope: { include_channels: [id(1)], exclude_channels: [id(2)], ...scope },
					triggers: [
						words,
						regex,
						{ type: "Links", mode: "Allow", domain_dictionaries: ["domains"], include_subdomains: false },
						{ type: "Mentions", maximum: 5, count_roles: false, count_everyone: true, count_duplicates: true },
						{ type: "MessageSpam", amount: 5, within_ms: 5_000 },
						{ type: "DuplicateSpam", amount: 3, within_ms: 10_000, case_sensitive: true },
						{ type: "AttachmentSpam", amount: 1, within_ms: 60_000 },
						{ type: "Caps", percentage: 72.5, minimum_characters: 20 },
						{ type: "MessageLength", maximum: 2_000 },
						{ type: "Content", allow: ["Text", "Embeds"] }
					],
					actions: [
						{ type: "Delete" },
						{ type: "CreateMessage", message_id: "notice", channel_id: "${message_channel_id}", reference_id: "${message_id}", delete_after_ms: 5_000 },
						{ type: "CreateMessage", message_id: "alert", channel_id: id(7) },
						{ type: "Alert", message_id: "alert" },
						{ type: "DirectMessage", message_id: "notice" },
						infractions,
						{ type: "AddRoles", roles: [id(1), id(2)] },
						{ type: "RemoveRoles", roles: [id(3)] },
						{ type: "SetRoles", roles: [] }
					]
				},
				{ id: "links", name: "Links", triggers: [{ type: "Links", domain_dictionaries: ["domains"] }], actions: [{ type: "Delete" }] }
			],
			native_rules: [
				{ rule_id: id(9), name: "Discord's", enabled: false, execution_action: 3, cooldown_ms: 0, actions: [{ type: "Alert", message_id: "alert" }, infractions] }
			],
			name_rules: [
				{
					id: "names", name: "Names", priority: -1, match: "Any", affects_administrators: true, scope,
					triggers: [words, regex],
					actions: [{ type: "Rename" }, { type: "DirectMessage", message_id: "notice" }, { type: "Alert", message_id: "alert" }, { type: "CreateInfractions", kick: { reason: "Name" } }]
				}
			],
			dehoist_names: true,
			dehoist_exempt_roles: [id(1)]
		},
		infractions: {
			track_native_punishments: false, purge_evidence: false,
			enforce_reason_on: ["Warn", "Ban"], notify_target_on: ["Mute"], notify_target_on_management: ["Deletion"],
			list_page_size: 10,
			immune_roles: { global: [id(1)], warn: [], mute: [id(2)], kick: [], ban: [id(3)] },
			evidence_manager_roles: [id(4)], message_evidence_count: 10,
			media_evidence: {
				enabled: true, webhook: webhook(6), save_replied_files: false, delete_stored_files: false,
				delete_with_message: true, spoiler: false, acceptance: { version: 1, user_id: id(1), accepted_at: 1_767_225_600_000 }
			},
			defaults: { warning_expiration: "30d", mute_expiration: "1h", ban_expiration: "never" },
			actions: {
				Warn: [{ type: "AddRoles", roles: [id(1)] }, post, { type: "CreateMessage", channel_id: id(2) }],
				Mute: [{ type: "SetRoles", roles: [id(2)] }], Kick: [post], Ban: [post, post],
				Unmute: [{ type: "RemoveRoles", roles: [id(3)] }], Unban: [post]
			},
			thresholds: [
				{
					id: "three-warns", action: "Warn", type: "Manual", count: 3, time_window: 604_800_000,
					actions: [
						{ ...infractions, warn: { ...infractions.warn, run_actions: false } },
						{ type: "CreateMessage", channel_id: id(1), template: { content: "${target_mention}: ${threshold_count} in ${threshold_window}" } },
						{ type: "DirectMessage", template: { content: "You reached ${threshold_count}." } },
						{ type: "AddRoles", roles: [id(1)] }
					],
					repeat_punishment: true
				},
				{ id: "ban", action: "Mute", count: 5, actions: [{ type: "CreateInfractions", kick: { reason: "Mutes" } }] }
			]
		},
		ban_requests: {
			enabled: true, webhook: webhook(1), automatically_timeout: true, enforce_submission_reason: false,
			enforce_deny_reason: false, notify_target: false, notify_requester: false, immune_roles: [id(1)],
			notify_roles: ["here", id(2)], reviewer_roles: [id(3)], require_discord_permissions: true,
			delete_submission_on_review: true, delete_message_seconds: 86_400, reminder
		},
		message_reports: {
			enabled: true, webhook: webhook(2), enforce_report_reason: false,
			reason_modal: { title: "Report", label: "Why?", placeholder: "Tell us" }, default_reason: "None given",
			enforce_member_in_guild: false, delete_submission_on_review: true, auto_disregard_after: "3d",
			automation: {
				on_message_deleted: { repaint: "resolve", reviewer: "disregard", moderator: "none", bot: "resolve", ban: "resolve", author: "none" },
				delete_message_on_resolve: true
			},
			immune_roles: [id(1)], notify_roles: ["everyone", id(2)], reviewer_roles: [id(3)], require_discord_permissions: true,
			blacklisted_users: [id(4), { user_id: id(5), until: 1_767_225_600 }, { user_id: id(6) }], reminder
		},
		highlights: { enabled: true, max_patterns: 25, notification_cooldown_ms: 0 },
		quick_actions: {
			max_actions_per_user: 20,
			mutes: { ...access, purge_limit: 50, purge_evidence: false },
			purges: { ...access, maximum: 200 }
		},
		lockdown: { denied_permissions: ["SendMessages", "ViewChannel"], locked_roles: [id(1)], lockdown_channels: [id(2), id(3)], enforce_reason: true },
		join_protection: {
			screen_joins: true, minimum_account_age_ms: 86_400_000, require_avatar: true,
			blocked_username_pattern_dictionaries: ["patterns"], ...disguises, screening_action: "AddRoles", screening_roles: [id(1)]
		},
		adaptive_slowmode: {
			groups: [
				{ type: "Automatic", name: "Chats", channels: [id(1), id(2)], maximum_slowmode_ms: 60_000, sensitivity: "High", minimum_messages: 20 },
				{ type: "Thresholds", name: "Media", channels: [id(3)], triggers: [{ messages: 10, authors: 4, window_ms: 5_000, slowmode_ms: 5_000 }, { messages: 30, slowmode_ms: 30_000 }] }
			],
			calm_period_ms: 60_000
		},
		storage: {
			cleanup: {
				messages: { enabled: true, trigger_percent: 85, target_percent: 60, older_than_ms: 86_400_000, bypass_overflow: true },
				media: { enabled: true, trigger_percent: 95, target_percent: 0, older_than_ms: null, bypass_overflow: false }
			}
		},
		responses: {
			error_delete_after_ms: 5_000,
			overrides: [
				{ key: "ping.done", enabled: false, template: { content: "Pong" } },
				{ key: "search_messages.done", template: { content: "Found" }, removed_attachments: ["messages_file"] }
			]
		},
		dictionaries: [
			{ type: "Words", id: "bad-words", name: "Bad words", entries: ["one", " two words "] },
			{ type: "Patterns", id: "patterns", name: "Patterns", entries: ["b[a4]d", " spaced "] },
			{ type: "Domains", id: "domains", name: "Domains", entries: ["Example.COM", "discord.gg"] }
		]
	},
	instance: {
		database: {
			bot_errors: { cleanup_interval: "2h" },
			messages: { ttl: 604_800_000, insert_interval: "5m", delete_interval: "1h" },
			infractions: { removal_job_interval: "30s" },
			reports: { expiration_job_interval: "1.5m" }
		},
		plugins: { apps: [{ id: "app_one", name: "App One" }], version_grace_days: 30 },
		detection: {
			jev: { model: "jev-1", timeout: "5s", max_concurrency: 8, requests_per_minute: 600, bypass_characters: 1_000, images: false },
			media: { max_bytes: 1_000_000, max_items: 2, max_frames: 2, max_frames_per_scan: 4, max_edge: 512, timeout: "10s" },
			queue: { max_wait: "1m", gate_depth: 10, gate_cooldown: "30s" },
			reuse: { lifetime: "2h", max_entries: 100 }, statuses: true, sentiment: { requests_per_minute: 0 }
		}
	},
	user: { highlights: { notification: { enabled: false, template: { content: "Hey" } } } }
};
