// Written by crates/rules-wasm/tests/generated.rs. Don't edit it.

import type { JsonObject } from "./Types.js";

export type Automod = {
	enabled: boolean;
	messages: AutomodMessage[];
	rules: AutomodRule[];
	native_rules: AutomodNativeRule[];
	name_rules: AutomodNameRule[];
	dehoist_names: boolean;
	dehoist_exempt_roles: string[];
};

export type AutomodAction = {
	type: "Delete";
} | {
	type: "CreateMessage";
	message_id: string;
	channel_id: string;
	reference_id: string | null;
	delete_after_ms: number | null;
} | {
	type: "Alert";
	message_id: string;
} | {
	type: "DirectMessage";
	message_id: string;
} | {
	type: "CreateInfractions";
	warn: AutomodWarning | null;
	mute: AutomodMute | null;
	kick: AutomodKick | null;
	ban: AutomodBan | null;
} | {
	type: "AddRoles";
	roles: string[];
} | {
	type: "RemoveRoles";
	roles: string[];
} | {
	type: "SetRoles";
	roles: string[];
};

export type AutomodBan = {
	reason: string;
	duration: string | null;
	delete_message_seconds: number;
	notify_target: boolean | null;
};

export type AutomodFollowUpAction = {
	type: "CreateMessage";
	message_id: string;
	channel_id: string;
	reference_id: string | null;
	delete_after_ms: number | null;
} | {
	type: "Alert";
	message_id: string;
} | {
	type: "DirectMessage";
	message_id: string;
} | {
	type: "CreateInfractions";
	warn: AutomodWarning | null;
	mute: AutomodMute | null;
	kick: AutomodKick | null;
	ban: AutomodBan | null;
} | {
	type: "AddRoles";
	roles: string[];
} | {
	type: "RemoveRoles";
	roles: string[];
} | {
	type: "SetRoles";
	roles: string[];
};

export type AutomodKick = {
	reason: string;
	notify_target: boolean | null;
};

export type AutomodMemberScope = {
	include_roles: string[];
	exclude_roles: string[];
	include_users: string[];
	exclude_users: string[];
};

export type AutomodMessage = {
	id: string;
	template: JsonObject;
};

export type AutomodMute = {
	reason: string;
	duration: string;
	notify_target: boolean | null;
};

export type AutomodNameAction = {
	type: "Rename";
} | {
	type: "DirectMessage";
	message_id: string;
} | {
	type: "Alert";
	message_id: string;
} | {
	type: "CreateInfractions";
	warn: AutomodWarning | null;
	mute: AutomodMute | null;
	kick: AutomodKick | null;
	ban: AutomodBan | null;
} | {
	type: "AddRoles";
	roles: string[];
} | {
	type: "RemoveRoles";
	roles: string[];
} | {
	type: "SetRoles";
	roles: string[];
};

export type AutomodNameRule = {
	id: string;
	name: string;
	enabled: boolean;
	priority: number;
	match: "Any" | "All";
	stop_processing: boolean;
	affects_administrators: boolean;
	scope: AutomodMemberScope;
	triggers: AutomodNameTrigger[];
	actions: AutomodNameAction[];
};

export type AutomodNameTrigger = {
	type: "Words";
	word_dictionaries: string[];
	match: "Contains" | "Exact" | "WholeWord";
	case_sensitive: boolean;
	normalize: boolean;
	confusables: boolean;
	hidden_characters: boolean;
	leetspeak: boolean;
	spaced_letters: boolean;
} | {
	type: "Regex";
	pattern_dictionaries: string[];
	case_sensitive: boolean;
	normalize: boolean;
	confusables: boolean;
	hidden_characters: boolean;
	leetspeak: boolean;
	spaced_letters: boolean;
};

export type AutomodNativeRule = {
	rule_id: string;
	name: string;
	enabled: boolean;
	execution_action: 1 | 2 | 3 | 4;
	cooldown_ms: number;
	actions: AutomodFollowUpAction[];
};

export type AutomodRule = {
	id: string;
	name: string;
	enabled: boolean;
	priority: number;
	match: "Any" | "All";
	stop_processing: boolean;
	affects_webhooks: boolean;
	affects_administrators: boolean;
	cooldown_ms: number;
	scope: AutomodScope;
	triggers: AutomodTrigger[];
	actions: AutomodAction[];
};

export type AutomodScope = {
	include_channels: string[];
	exclude_channels: string[];
	include_roles: string[];
	exclude_roles: string[];
	include_users: string[];
	exclude_users: string[];
};

export type AutomodTrigger = {
	type: "Words";
	word_dictionaries: string[];
	match: "Contains" | "Exact" | "WholeWord";
	case_sensitive: boolean;
	normalize: boolean;
	confusables: boolean;
	hidden_characters: boolean;
	leetspeak: boolean;
	spaced_letters: boolean;
} | {
	type: "Regex";
	pattern_dictionaries: string[];
	case_sensitive: boolean;
	normalize: boolean;
	confusables: boolean;
	hidden_characters: boolean;
	leetspeak: boolean;
	spaced_letters: boolean;
} | {
	type: "Links";
	mode: "Allow" | "Block";
	domain_dictionaries: string[];
	include_subdomains: boolean;
} | {
	type: "Mentions";
	maximum: number;
	count_roles: boolean;
	count_everyone: boolean;
	count_duplicates: boolean;
} | {
	type: "MessageSpam";
	amount: number;
	within_ms: number;
} | {
	type: "DuplicateSpam";
	amount: number;
	within_ms: number;
	case_sensitive: boolean;
} | {
	type: "AttachmentSpam";
	amount: number;
	within_ms: number;
} | {
	type: "Caps";
	percentage: number;
	minimum_characters: number;
} | {
	type: "MessageLength";
	maximum: number;
} | {
	type: "Content";
	allow: ("Text" | "Links" | "Attachments" | "Embeds")[];
};

export type AutomodWarning = {
	reason: string;
	duration: string | null;
	notify_target: boolean | null;
};

export type CommandOverride = {
	enabled?: boolean;
	ephemeral?: boolean;
	delete_input_after?: number | null;
	delete_output_after?: number | null;
	aliases?: string[];
};

export type Commands = {
	prefixes: string[];
	disable_mention_prefix: boolean;
	ephemeral: boolean;
	custom: CustomCommand[];
	tables: CustomCommandTable[];
	overrides: Record<string, CommandOverride>;
};

export type CustomCommand = {
	name: string;
	description: string;
	enabled: boolean;
	aliases: string[];
	permissions: ("Administrator" | "ManageGuild" | "ManageRoles" | "ManageChannels" | "ManageMessages" | "ManageNicknames" | "ManageThreads" | "ModerateMembers" | "KickMembers" | "BanMembers" | "ViewAuditLog" | "MentionEveryone")[];
	ephemeral: boolean | null;
	delete_input_after: number | null;
	delete_output_after: number | null;
	messages: CustomCommandCommandMessages;
	cooldown: CustomCommandCooldown | null;
	arguments: CustomCommandArgument[];
	steps: CustomCommandStep[];
};

export type CustomCommandArgument = {
	name: string;
	description: string;
	type: "string" | "text" | "integer" | "number" | "boolean" | "user" | "member" | "channel" | "role" | "duration" | "choice";
	required: boolean;
	flag: boolean;
	short: string | null;
	min: number | null;
	max: number | null;
	choices: CustomCommandArgumentChoice[];
	default: string | number | boolean | null;
	autocomplete: string | null;
	messages: CustomCommandArgumentMessages;
};

export type CustomCommandArgumentChoice = {
	name: string;
	value: string;
};

export type CustomCommandArgumentMessages = {
	missing: {
		response: string;
	} | {
		template: JsonObject;
	} | null;
	invalid: {
		response: string;
	} | {
		template: JsonObject;
	} | null;
};

export type CustomCommandCase = {
	values: (string | number | boolean)[];
	steps: CustomCommandStep[];
};

export type CustomCommandCommandMessages = {
	cooldown: {
		response: string;
	} | {
		template: JsonObject;
	} | null;
	failed: {
		response: string;
	} | {
		template: JsonObject;
	} | null;
	done: {
		response: string;
	} | {
		template: JsonObject;
	} | null;
	denied: {
		response: string;
	} | {
		template: JsonObject;
	} | null;
	expired: {
		response: string;
	} | {
		template: JsonObject;
	} | null;
	not_allowed: {
		response: string;
	} | {
		template: JsonObject;
	} | null;
	already_pressed: {
		response: string;
	} | {
		template: JsonObject;
	} | null;
};

export type CustomCommandCooldown = {
	scope: "user" | "channel" | "guild";
	duration: string;
	bypass_roles: string[];
};

export type CustomCommandForm = {
	title: string;
	fields: CustomCommandFormField[];
};

export type CustomCommandFormField = {
	name: string;
	label: string;
	style: "short" | "paragraph";
	required: boolean;
	placeholder: string;
	min_length: number | null;
	max_length: number | null;
};

export type CustomCommandPromptChoice = {
	value: string;
	label: string;
	style: "Primary" | "Secondary" | "Success" | "Danger";
	description: string;
	disabled: string;
	form: CustomCommandForm | null;
	steps: CustomCommandStep[];
};

export type CustomCommandStep = {
	type: "Reply";
	id: string | null;
	template: JsonObject;
	ephemeral: boolean | null;
} | {
	type: "SendMessage";
	id: string | null;
	channel: string;
	template: JsonObject;
} | {
	type: "Fail";
	id: string | null;
	template: JsonObject;
} | {
	type: "Stop";
	id: string | null;
} | {
	type: "SetVariable";
	id: string | null;
	name: string;
	value: string;
} | {
	type: "If";
	id: string | null;
	condition: string;
	then: CustomCommandStep[];
	else: CustomCommandStep[];
} | {
	type: "Switch";
	id: string | null;
	value: string;
	cases: CustomCommandCase[];
	default: CustomCommandStep[];
} | {
	type: "GetMember";
	id: string | null;
	user: string;
} | {
	type: "GetInfractions";
	id: string | null;
	user: string;
	limit: number;
	actions: ("Warn" | "Mute" | "Kick" | "Ban" | "Unmute" | "Unban")[];
	include_inactive: boolean;
} | {
	type: "Punish";
	id: string | null;
	action: "Warn" | "Mute" | "Kick" | "Ban" | "Unmute" | "Unban";
	user: string;
	reason: string;
	duration: string;
	respond: boolean;
	on_error: "fail" | "continue";
} | {
	type: "AddRoles";
	id: string | null;
	user: string;
	roles: string[];
	on_error: "fail" | "continue";
} | {
	type: "RemoveRoles";
	id: string | null;
	user: string;
	roles: string[];
	on_error: "fail" | "continue";
} | {
	type: "DirectMessage";
	id: string | null;
	user: string;
	template: JsonObject;
	on_error: "fail" | "continue";
} | {
	type: "ManageMessage";
	id: string | null;
	action: "Delete" | "Pin" | "Unpin";
	channel: string;
	message: string;
	on_error: "fail" | "continue";
} | {
	type: "UpdateInfraction";
	id: string | null;
	infraction: string;
	reason: string;
	duration: string;
	on_error: "fail" | "continue";
} | {
	type: "DeleteInfraction";
	id: string | null;
	infraction: string;
	undo: boolean;
	on_error: "fail" | "continue";
} | {
	type: "SetNickname";
	id: string | null;
	user: string;
	nickname: string;
	on_error: "fail" | "continue";
} | {
	type: "Timeout";
	id: string | null;
	user: string;
	duration: string;
	on_error: "fail" | "continue";
} | {
	type: "Wait";
	id: string | null;
	delay_ms: number;
} | {
	type: "Prompt";
	id: string | null;
	template: JsonObject;
	choices: CustomCommandPromptChoice[];
	input: "buttons" | "menu";
	placeholder: string;
	min_choices: number;
	max_choices: number;
	allowed: "executor" | "members_with_access" | "member";
	allowed_user: string;
	act_as: "presser" | "executor";
	expires_after_ms: number;
	ephemeral: boolean | null;
	presses: "once" | "many";
	columns: number;
	in_place: boolean;
	once_per_member: boolean;
	expired: CustomCommandStep[];
} | {
	type: "EditMessage";
	id: string | null;
	channel: string;
	message: string;
	template: JsonObject;
	on_error: "fail" | "continue";
} | {
	type: "Lookup";
	id: string | null;
	table: string;
	key: string;
	random: boolean;
} | {
	type: "Remember";
	id: string | null;
	scope: "server" | "member";
	user: string;
	key: string;
	value: string;
	operation: "set" | "add";
} | {
	type: "Recall";
	id: string | null;
	scope: "server" | "member";
	user: string;
	key: string;
} | {
	type: "Forget";
	id: string | null;
	scope: "server" | "member";
	user: string;
	key: string;
} | {
	type: "Schedule";
	id: string | null;
	delay: string;
	steps: CustomCommandStep[];
} | {
	type: "Repeat";
	id: string | null;
	condition: string;
	limit: number;
	steps: CustomCommandStep[];
} | {
	type: "Leaderboard";
	id: string | null;
	key: string;
	order: "highest" | "lowest";
	limit: number;
} | {
	type: "ForEach";
	id: string | null;
	list: string;
	as: string;
	limit: number;
	steps: CustomCommandStep[];
};

export type CustomCommandTable = {
	name: string;
	description: string;
	entries: CustomCommandTableEntry[];
};

export type CustomCommandTableEntry = {
	key: string;
	value: string;
};

export type Detection = {
	enabled: boolean;
	reviewer_roles: string[];
	punishment_cooldown_ms: number;
	statistics_days: number;
	plugins: GuildPlugins;
	alerts: DetectionAlerts;
	content_analysis: DetectionContentAnalysis;
	report_signals: boolean;
	risk_analysis: DetectionRiskAnalysis;
	account_content: DetectionAccountContent;
	alt_patterns: DetectionAltPattern[];
	live: DetectionLive;
	signals: Record<string, DetectionKindSettings>;
	flows: DetectionFlow[];
};

export type DetectionAccountContent = {
	surfaces: DetectionAccountSurfaces;
	scan_share_percent: number;
	history_days: number;
	reuse_images: boolean;
};

export type DetectionAccountSurfaces = {
	username: boolean;
	display_name: boolean;
	nickname: boolean;
	avatar: boolean;
	server_avatar: boolean;
	avatar_decoration: boolean;
	banner: boolean;
	server_banner: boolean;
	server_tag: boolean;
	custom_status: boolean;
};

export type DetectionAlerts = {
	webhook: GuildWebhook | null;
	mention_roles: string[];
	mention_again: "never" | "escalation" | "band";
};

export type DetectionAltPattern = {
	id: string;
	name: string;
	pattern: string;
	senders: string[];
	channel_id: string | null;
	enabled: boolean;
};

export type DetectionBannedName = {
	enabled: boolean;
	alike_percent: number;
	banned_within_days: number;
	compare_avatars: boolean;
	avatar_alike_percent: number;
	avatar_alone_percent: number;
};

export type DetectionChannelSpike = {
	enabled: boolean;
	messages_per_minute: number;
	times_usual: number;
};

export type DetectionCheck = {
	enabled: boolean;
};

export type DetectionContentAnalysis = {
	enabled: boolean;
	reuse_results: boolean;
	image_backup: boolean;
	gate_sensitivity: "lenient" | "medium" | "strict";
	priority_threshold: number;
	priority_half_life_days: number;
	skipped_storage_percent: number;
	sampling: boolean;
	rescan_edits: boolean;
	rescan_hot_channels: boolean;
	rescans_per_member: number;
	include_channels: string[];
	exclude_channels: string[];
	immune_roles: string[];
	context: DetectionScanContext;
	media_when: string;
	filter_bypass: DetectionFilterBypass;
	custom_signals: DetectionCustomSignal[];
};

export type DetectionCopyPaste = {
	enabled: boolean;
	members: number;
	joined_within_hours: number;
};

export type DetectionCustomSignal = {
	id: string;
	name: string;
	instructions: string;
	enabled: boolean;
	cutoff: number;
	weight: number;
	min_confidence: number;
	expires_after: string;
	ask_when: string;
	only_when_asked: boolean;
	reads: "messages" | "accounts" | "both";
};

export type DetectionFilterBypass = {
	enabled: boolean;
	cutoff: number;
	use_automod_rules: boolean;
	word_dictionaries: string[];
	pattern_dictionaries: string[];
	ask_when: string;
};

export type DetectionFlagSurge = {
	enabled: boolean;
	signals: number;
	within_minutes: number;
};

export type DetectionFlow = {
	id: string;
	name: string;
	enabled: boolean;
	listens: DetectionListens;
	case_subject: "member" | "signal";
	threshold: number;
	strong_weight: number;
	min_kinds: number;
	band_width: number;
	on_signal: DetectionFlowStep[];
	on_review: DetectionReviewSteps;
	levels: DetectionLevel[];
	safety: DetectionSafety;
	overflow: "refuse" | "expire_oldest" | "close_automatically";
};

export type DetectionFlowCase = {
	values: (string | number | boolean)[];
	steps: DetectionFlowStep[];
};

export type DetectionFlowStep = {
	type: "If";
	condition: string;
	then: DetectionFlowStep[];
	else: DetectionFlowStep[];
} | {
	type: "Switch";
	value: string;
	cases: DetectionFlowCase[];
	default: DetectionFlowStep[];
} | {
	type: "SetVariable";
	name: string;
	value: string;
} | {
	type: "Stop";
} | {
	type: "Ignore";
} | {
	type: "Close";
} | {
	type: "Escalate";
} | {
	type: "Route";
	flow: string;
} | {
	type: "DeleteContent";
} | {
	type: "Infraction";
	action: "Warn" | "Mute" | "Kick" | "Ban";
	duration: string | null;
	reason: string | null;
} | {
	type: "Notify";
} | {
	type: "Log";
} | {
	type: "AskJev";
	signal: string;
	messages: number;
};

export type DetectionHostileChannel = {
	enabled: boolean;
	mean_score: number;
	messages: number;
	samples_per_minute: number;
};

export type DetectionJoinWave = {
	enabled: boolean;
	joins: number;
	within_seconds: number;
};

export type DetectionKindSettings = {
	enabled: boolean;
	weight: number | null;
	min_confidence: number | null;
	expires_after: string | null;
};

export type DetectionLevel = {
	min_score: number;
	review: "automatic" | "manual";
	steps: DetectionFlowStep[];
};

export type DetectionListens = {
	sources: ("Content" | "Risk" | "Report" | "Plugin")[];
	kinds: string[];
};

export type DetectionLive = {
	hot_signals_5m: number;
	hot_signals_15m: number;
};

export type DetectionMassMention = {
	enabled: boolean;
	mentions: number;
};

export type DetectionPeaks = {
	webhook: GuildWebhook | null;
	mention_roles: string[];
	repeat_after_minutes: number;
};

export type DetectionQuickReturn = {
	enabled: boolean;
	within_days: number;
};

export type DetectionReviewSteps = {
	confirmed: DetectionFlowStep[];
	false_positive: DetectionFlowStep[];
};

export type DetectionRiskAnalysis = {
	cooldown_minutes: number;
	young_account: DetectionYoungAccount;
	banned_name: DetectionBannedName;
	quick_return: DetectionQuickReturn;
	linked_banned: DetectionCheck;
	join_wave: DetectionJoinWave;
	copy_paste: DetectionCopyPaste;
	mass_mention: DetectionMassMention;
	channel_spike: DetectionChannelSpike;
	flag_surge: DetectionFlagSurge;
	hostile_channel: DetectionHostileChannel;
	name_rule: DetectionCheck;
	join_screen: DetectionCheck;
	peaks: DetectionPeaks;
};

export type DetectionSafety = {
	min_action_confidence: number;
	act_on_fallback: boolean;
};

export type DetectionScanContext = {
	recent_messages: number;
	reply_chain: number;
	earlier_flagged: number;
	characters: number;
};

export type DetectionYoungAccount = {
	enabled: boolean;
	younger_than_days: number;
};

export type Dictionary = {
	type: "Words";
	id: string;
	name: string;
	entries: string[];
} | {
	type: "Patterns";
	id: string;
	name: string;
	entries: string[];
} | {
	type: "Domains";
	id: string;
	name: string;
	entries: string[];
};

export type Guild = {
	logging: GuildLogging;
	transcripts: GuildTranscripts;
	dashboard: GuildDashboard;
	automod: Automod;
	infractions: ModerationInfractions;
	ban_requests: ModerationBanRequests;
	message_reports: ModerationMessageReports;
	commands: Commands;
	highlights: GuildHighlights;
	quick_actions: ModerationQuickActions;
	lockdown: ModerationLockdown;
	join_protection: ModerationJoinProtection;
	adaptive_slowmode: ModerationAdaptiveSlowmode;
	storage: TierStorage;
	detection: Detection;
	responses: GuildResponses;
	dictionaries: Dictionary[];
};

export type GuildChannelLog = {
	webhooks: GuildWebhook[];
	events: ("Create" | "Update" | "Delete")[];
	ignored_channels: string[];
};

export type GuildDashboard = {
	users: string[];
	roles: string[];
	moderation_users: string[];
	moderation_roles: string[];
	require_editor_permissions: boolean;
};

export type GuildDestination = {
	webhooks: GuildWebhook[];
};

export type GuildEvidenceLog = {
	webhooks: GuildWebhook[];
	always_send: boolean;
};

export type GuildHighlightNotification = {
	enabled: boolean;
	template?: JsonObject;
};

export type GuildHighlights = {
	enabled: boolean;
	max_patterns: number;
	notification_cooldown_ms: number;
};

export type GuildInfractionLog = {
	webhooks: GuildWebhook[];
	ignored_users: string[];
	ignored_roles: string[];
};

export type GuildLogging = {
	automod: GuildDestination;
	infractions: GuildInfractionLog;
	evidence: GuildEvidenceLog;
	quick_mutes: GuildQuickActionLog;
	quick_purges: GuildQuickActionLog;
	quick_mute_results: GuildDestination;
	quick_purge_results: GuildDestination;
	reports: GuildDestination;
	ban_requests: GuildDestination;
	ban_request_results: GuildDestination;
	messages: GuildMessageLog;
	members: GuildMemberLog;
	channels: GuildChannelLog;
	join_protection: GuildDestination;
	name_filter: GuildDestination;
	detection: GuildDestination;
	roles: GuildRoleLog;
};

export type GuildMemberLog = {
	webhooks: GuildWebhook[];
	events: ("Join" | "Leave" | "Update")[];
	ignore_bots: boolean;
	ignored_users: string[];
	ignored_roles: string[];
};

export type GuildMessageLog = {
	webhooks: GuildWebhook[];
	events: ("Delete" | "Update" | "BulkDelete")[];
	ignore_bots: boolean;
	ignored_channels: string[];
	ignored_users: string[];
	ignored_roles: string[];
};

export type GuildPluginApp = {
	id: string;
	name: string | null;
	kinds: GuildPluginKind[];
};

export type GuildPluginKind = {
	kind: string;
	label: string;
	weight: number;
	min_confidence: number;
	expires_after: string;
};

export type GuildPlugins = {
	quiet_after_minutes: number;
	apps: GuildPluginApp[];
};

export type GuildQuickActionLog = {
	webhooks: GuildWebhook[];
	ignored_channels: string[];
	ignored_users: string[];
	ignored_roles: string[];
};

export type GuildReminder = {
	enabled: boolean;
	after_ms: number;
	repeat_ms: number;
	mention_roles: string[];
};

export type GuildResponseOverride = {
	key: string;
	enabled: boolean;
	template: JsonObject;
	removed_attachments?: string[];
};

export type GuildResponses = {
	error_delete_after_ms: number | null;
	overrides: GuildResponseOverride[];
};

export type GuildRoleLog = {
	webhooks: GuildWebhook[];
	events: ("Create" | "Update" | "Delete")[];
	ignored_roles: string[];
};

export type GuildTranscripts = {
	enabled: boolean;
	retention_days: number | null;
};

export type GuildUser = {
	highlights: GuildUserHighlights;
};

export type GuildUserHighlights = {
	notification: GuildHighlightNotification | null;
};

export type GuildWebhook = {
	url: string;
	channel_id: string;
};

export type ModerationAcceptance = {
	version: number;
	user_id: string;
	accepted_at: number;
};

export type ModerationAdaptiveSlowmode = {
	groups: ModerationSlowmodeGroup[];
	calm_period_ms: number;
};

export type ModerationAutomation = {
	on_message_deleted: ModerationDeletionOutcomes;
	delete_message_on_resolve: boolean;
};

export type ModerationBanRequests = {
	enabled: boolean;
	webhook: GuildWebhook | null;
	automatically_timeout: boolean;
	enforce_submission_reason: boolean;
	enforce_deny_reason: boolean;
	notify_target: boolean;
	notify_requester: boolean;
	immune_roles: string[];
	notify_roles: string[];
	reviewer_roles: string[];
	require_discord_permissions: boolean;
	delete_submission_on_review: boolean;
	delete_message_seconds: number | null;
	reminder: GuildReminder;
};

export type ModerationChannelScope = {
	channel_id: string;
	type: "Include" | "Exclude";
};

export type ModerationDeletionOutcomes = {
	repaint: "none" | "resolve" | "disregard";
	reviewer: "none" | "resolve" | "disregard";
	moderator: "none" | "resolve" | "disregard";
	bot: "none" | "resolve" | "disregard";
	ban: "none" | "resolve" | "disregard";
	author: "none" | "resolve" | "disregard";
};

export type ModerationExpirations = {
	warning_expiration: string | null;
	mute_expiration: string | null;
	ban_expiration: string | null;
};

export type ModerationImmuneRoles = {
	global: string[];
	warn: string[];
	mute: string[];
	kick: string[];
	ban: string[];
};

export type ModerationInfractionAction = {
	type: "AddRoles";
	roles: string[];
} | {
	type: "RemoveRoles";
	roles: string[];
} | {
	type: "SetRoles";
	roles: string[];
} | {
	type: "CreateMessage";
	template: JsonObject;
	channel_id: string;
	reference_id: string | null;
	delete_after_ms: number | null;
};

export type ModerationInfractionActions = {
	Warn: ModerationInfractionAction[];
	Mute: ModerationInfractionAction[];
	Kick: ({
		type: "CreateMessage";
		template: JsonObject;
		channel_id: string;
		reference_id: string | null;
		delete_after_ms: number | null;
	})[];
	Ban: ({
		type: "CreateMessage";
		template: JsonObject;
		channel_id: string;
		reference_id: string | null;
		delete_after_ms: number | null;
	})[];
	Unmute: ModerationInfractionAction[];
	Unban: ({
		type: "CreateMessage";
		template: JsonObject;
		channel_id: string;
		reference_id: string | null;
		delete_after_ms: number | null;
	})[];
};

export type ModerationInfractions = {
	track_native_punishments: boolean;
	purge_evidence: boolean;
	enforce_reason_on: ("Warn" | "Mute" | "Kick" | "Ban" | "Unmute" | "Unban")[];
	notify_target_on: ("Warn" | "Mute" | "Kick" | "Ban" | "Unmute" | "Unban")[];
	notify_target_on_management: ("ReasonUpdate" | "ExpirationUpdate" | "Deletion")[];
	list_page_size: number;
	immune_roles: ModerationImmuneRoles;
	evidence_manager_roles: string[];
	message_evidence_count: number;
	media_evidence: ModerationMediaEvidence;
	defaults: ModerationExpirations;
	actions: ModerationInfractionActions;
	thresholds: ModerationThreshold[];
};

export type ModerationJoinProtection = {
	screen_joins: boolean;
	minimum_account_age_ms: number | null;
	require_avatar: boolean;
	blocked_username_pattern_dictionaries: string[];
	confusables: boolean;
	hidden_characters: boolean;
	leetspeak: boolean;
	spaced_letters: boolean;
	screening_action: "None" | "AddRoles" | "Kick" | "Ban";
	screening_roles: string[];
};

export type ModerationLockdown = {
	denied_permissions: ("SendMessages" | "SendMessagesInThreads" | "CreatePublicThreads" | "CreatePrivateThreads" | "AddReactions" | "AttachFiles" | "EmbedLinks" | "UseExternalEmojis" | "UseExternalStickers" | "SendVoiceMessages" | "SendPolls" | "UseApplicationCommands" | "Connect" | "Speak" | "Stream" | "ViewChannel")[];
	locked_roles: string[];
	lockdown_channels: string[];
	enforce_reason: boolean;
};

export type ModerationMediaEvidence = {
	enabled: boolean;
	webhook: GuildWebhook | null;
	save_replied_files: boolean;
	delete_stored_files: boolean;
	delete_with_message: boolean;
	spoiler: boolean;
	acceptance: ModerationAcceptance | null;
};

export type ModerationMessageReports = {
	enabled: boolean;
	webhook: GuildWebhook | null;
	enforce_report_reason: boolean;
	reason_modal: ModerationReasonForm;
	default_reason: string | null;
	enforce_member_in_guild: boolean;
	delete_submission_on_review: boolean;
	auto_disregard_after: string | null;
	automation: ModerationAutomation;
	immune_roles: string[];
	notify_roles: ("here" | "everyone" | string)[];
	reviewer_roles: string[];
	require_discord_permissions: boolean;
	blacklisted_users: ModerationReportBlock[];
	reminder: GuildReminder;
};

export type ModerationQuickActions = {
	max_actions_per_user: number;
	mutes: ModerationQuickMutes;
	purges: ModerationQuickPurges;
};

export type ModerationQuickMutes = {
	enabled: boolean;
	purge_limit: number;
	purge_evidence: boolean;
	allowed_roles: string[];
	channel_scopes: ModerationChannelScope[];
	require_discord_permissions: boolean;
};

export type ModerationQuickPurges = {
	enabled: boolean;
	maximum: number;
	allowed_roles: string[];
	channel_scopes: ModerationChannelScope[];
	require_discord_permissions: boolean;
};

export type ModerationReasonForm = {
	title: string;
	label: string;
	placeholder: string | null;
};

export type ModerationReportBlock = {
	user_id: string;
	until: number | null;
};

export type ModerationSlowmodeGroup = {
	type: "Automatic";
	name: string;
	channels: string[];
	maximum_slowmode_ms: number;
	sensitivity: "Low" | "Normal" | "High";
	minimum_messages: number;
} | {
	type: "Thresholds";
	name: string;
	channels: string[];
	triggers: ModerationSlowmodeTrigger[];
};

export type ModerationSlowmodeTrigger = {
	messages: number;
	authors: number;
	window_ms: number;
	slowmode_ms: number;
};

export type ModerationThreshold = {
	id: string;
	action: "Warn" | "Mute" | "Kick" | "Ban";
	type: "Manual" | "Automatic";
	count: number;
	time_window?: number;
	actions: ModerationThresholdAction[];
	repeat_punishment: boolean;
};

export type ModerationThresholdAction = {
	type: "CreateInfractions";
	warn: ModerationThresholdWarning | null;
	mute: ModerationThresholdMute | null;
	kick: ModerationThresholdKick | null;
	ban: ModerationThresholdBan | null;
} | {
	type: "AddRoles";
	roles: string[];
} | {
	type: "RemoveRoles";
	roles: string[];
} | {
	type: "SetRoles";
	roles: string[];
} | {
	type: "CreateMessage";
	template: JsonObject;
	channel_id: string;
	reference_id: string | null;
	delete_after_ms: number | null;
} | {
	type: "DirectMessage";
	template: JsonObject;
};

export type ModerationThresholdBan = {
	reason: string;
	duration: string | null;
	delete_message_seconds: number;
	notify_target: boolean | null;
	run_actions: boolean;
};

export type ModerationThresholdKick = {
	reason: string;
	notify_target: boolean | null;
	run_actions: boolean;
};

export type ModerationThresholdMute = {
	reason: string;
	duration: string;
	notify_target: boolean | null;
	run_actions: boolean;
};

export type ModerationThresholdWarning = {
	reason: string;
	duration: string | null;
	notify_target: boolean | null;
	run_actions: boolean;
};

export type TierCleanup = {
	messages: TierCleanupRule;
	transcripts: TierCleanupRule;
	media: TierCleanupRule;
	detection: TierCleanupRule;
};

export type TierCleanupRule = {
	enabled: boolean;
	trigger_percent: number;
	target_percent: number;
	older_than_ms: number | null;
	bypass_overflow: boolean;
};

export type TierStorage = {
	cleanup: TierCleanup;
};

export const TIERS = [
  {
    "id": 0,
    "name": "Swatch"
  },
  {
    "id": 1,
    "name": "Paintbrush"
  }
] as const;

export const TIER_LIMITS = {
  "automod_rules": {
    "kind": "config",
    "label": "Automod rules",
    "unit": "rules",
    "values": [
      25,
      40
    ]
  },
  "automod_name_rules": {
    "kind": "config",
    "label": "Automod name rules",
    "unit": "name rules",
    "values": [
      5,
      10
    ]
  },
  "automod_messages": {
    "kind": "config",
    "label": "Automod messages",
    "unit": "messages",
    "values": [
      50,
      100
    ]
  },
  "custom_commands": {
    "kind": "config",
    "label": "Custom commands",
    "unit": "commands",
    "values": [
      20,
      30
    ]
  },
  "custom_command_tables": {
    "kind": "config",
    "label": "Custom command tables",
    "unit": "tables",
    "values": [
      5,
      10
    ]
  },
  "custom_command_table_entries": {
    "kind": "config",
    "label": "Entries per table",
    "unit": "entries",
    "values": [
      100,
      250
    ]
  },
  "open_message_reports": {
    "kind": "record",
    "label": "Open message reports",
    "unit": "reports",
    "values": [
      20,
      40
    ]
  },
  "account_fingerprints": {
    "kind": "record",
    "label": "Account fingerprints",
    "unit": "members",
    "values": [
      100000,
      250000
    ]
  },
  "account_links": {
    "kind": "record",
    "label": "Linked accounts",
    "unit": "links",
    "values": [
      1000,
      2500
    ]
  },
  "pending_ban_requests": {
    "kind": "record",
    "label": "Pending ban requests",
    "unit": "requests",
    "values": [
      25,
      50
    ]
  },
  "api_requests_per_minute": {
    "kind": "setting",
    "label": "API requests per minute",
    "unit": "requests",
    "values": [
      60,
      120
    ]
  },
  "quick_actions_per_member": {
    "kind": "setting",
    "label": "Quick actions per member",
    "unit": "of each type",
    "values": [
      10,
      20
    ]
  },
  "highlight_patterns": {
    "kind": "setting",
    "label": "Highlights per member",
    "unit": "highlights",
    "values": [
      15,
      50
    ]
  },
  "transcript_retention_days": {
    "kind": "setting",
    "label": "Transcript retention",
    "unit": "days",
    "values": [
      14,
      30
    ]
  },
  "audit_log_retention_days": {
    "kind": "retention",
    "label": "Audit log retention",
    "unit": "days",
    "values": [
      30,
      60
    ]
  },
  "error_log_retention_days": {
    "kind": "retention",
    "label": "Error log retention",
    "unit": "days",
    "values": [
      14,
      30
    ]
  },
  "live_events": {
    "kind": "retention",
    "label": "Live feed",
    "unit": "signals",
    "values": [
      2000,
      3000
    ]
  },
  "live_second_minutes": {
    "kind": "retention",
    "label": "Live per-second history",
    "unit": "minutes",
    "values": [
      30,
      45
    ]
  },
  "live_minute_hours": {
    "kind": "retention",
    "label": "Live per-minute history",
    "unit": "hours",
    "values": [
      24,
      36
    ]
  },
  "message_age_days": {
    "kind": "retention",
    "label": "Cached message age",
    "unit": "days",
    "values": [
      7,
      14
    ]
  },
  "message_storage_bytes": {
    "kind": "storage",
    "label": "Cached messages",
    "unit": "bytes",
    "values": [
      1073741824,
      2147483648
    ]
  },
  "transcript_storage_bytes": {
    "kind": "storage",
    "label": "Transcripts",
    "unit": "bytes",
    "values": [
      1073741824,
      2147483648
    ]
  },
  "media_storage_bytes": {
    "kind": "storage",
    "label": "Transcript media",
    "unit": "bytes",
    "values": [
      1073741824,
      4294967296
    ]
  },
  "media_file_bytes": {
    "kind": "storage",
    "label": "Largest saved file",
    "unit": "bytes",
    "values": [
      52428800,
      104857600
    ]
  },
  "detection_storage_bytes": {
    "kind": "storage",
    "label": "AI Auto Moderation data",
    "unit": "bytes",
    "values": [
      268435456,
      536870912
    ]
  },
  "jev_scans_per_minute": {
    "kind": "budget",
    "label": "AI scans per minute",
    "unit": "scans",
    "values": [
      30,
      30
    ]
  },
  "jev_scans_per_day": {
    "kind": "budget",
    "label": "AI scans per day",
    "unit": "scans",
    "values": [
      5000,
      5000
    ]
  },
  "jev_tokens_per_month": {
    "kind": "budget",
    "label": "AI tokens per month",
    "unit": "tokens",
    "values": [
      11000000,
      11000000
    ]
  },
  "custom_signals": {
    "kind": "config",
    "label": "Custom signals",
    "unit": "signals",
    "values": [
      10,
      15
    ]
  },
  "plugin_apps": {
    "kind": "config",
    "label": "Plugin apps",
    "unit": "apps",
    "values": [
      3,
      5
    ]
  },
  "detection_flows": {
    "kind": "config",
    "label": "Detection flows",
    "unit": "flows",
    "values": [
      5,
      8
    ]
  },
  "open_cases": {
    "kind": "record",
    "label": "Open cases",
    "unit": "cases",
    "values": [
      50,
      100
    ]
  },
  "case_age_days": {
    "kind": "retention",
    "label": "Open case age",
    "unit": "days",
    "values": [
      14,
      30
    ]
  },
  "signal_retention_days": {
    "kind": "retention",
    "label": "Signal retention",
    "unit": "days",
    "values": [
      14,
      21
    ]
  }
} as const;

export const LIMIT_CEILINGS = {
  "automod_rules": 400,
  "automod_name_rules": 100,
  "automod_messages": 1000,
  "custom_commands": 300,
  "custom_command_tables": 100,
  "custom_command_table_entries": 2500,
  "highlight_patterns": 500,
  "custom_signals": 150,
  "plugin_apps": 50,
  "detection_flows": 80
} as const;

export const STORAGE_QUOTA_LIMITS = {
  "messages": "message_storage_bytes",
  "transcripts": "transcript_storage_bytes",
  "media": "media_storage_bytes",
  "detection": "detection_storage_bytes"
} as const;

export const MAX_MESSAGE_AGE_DAYS = 14 as const;

export const MAX_DICTIONARIES = 500 as const;

export const MAX_DICTIONARY_ENTRIES = 5000 as const;

export const MAX_LOG_CHANNELS = 5 as const;

export const LOCK_PERMISSIONS = [
  "SendMessages",
  "SendMessagesInThreads",
  "CreatePublicThreads",
  "CreatePrivateThreads",
  "AddReactions",
  "AttachFiles",
  "EmbedLinks",
  "UseExternalEmojis",
  "UseExternalStickers",
  "SendVoiceMessages",
  "SendPolls",
  "UseApplicationCommands",
  "Connect",
  "Speak",
  "Stream",
  "ViewChannel"
] as const;

export const COMMAND_MESSAGE_KINDS = [
  "missing",
  "invalid",
  "cooldown",
  "failed",
  "done",
  "denied",
  "expired",
  "not_allowed",
  "already_pressed"
] as const;

export const BUILT_IN_COMMANDS = [
  {
    "name": "ban",
    "aliases": [
      "b",
      "banish"
    ],
    "isPunishment": true
  },
  {
    "name": "clear-infractions",
    "aliases": [
      "clear-cases",
      "clear-warns",
      "ci"
    ],
    "isPunishment": true
  },
  {
    "name": "clear-reports",
    "aliases": [],
    "feature": "message_reports"
  },
  {
    "name": "clear-ban-requests",
    "aliases": [],
    "feature": "ban_requests"
  },
  {
    "name": "delete-infraction",
    "aliases": [
      "delete-case",
      "remove-infraction",
      "remove-case",
      "del-infraction",
      "del-case",
      "di"
    ],
    "isPunishment": true
  },
  {
    "name": "evidence",
    "aliases": [
      "proof"
    ],
    "isPunishment": true
  },
  {
    "name": "help",
    "aliases": []
  },
  {
    "name": "highlights",
    "aliases": []
  },
  {
    "name": "inspect-infraction",
    "aliases": [
      "infraction",
      "case",
      "inspect-case",
      "view-infraction",
      "infraction-info",
      "ii"
    ],
    "isPunishment": true
  },
  {
    "name": "kick",
    "aliases": [
      "k",
      "boot"
    ],
    "isPunishment": true
  },
  {
    "name": "list-infractions",
    "aliases": [
      "list-warnings",
      "infractions",
      "warnings",
      "warns",
      "cases",
      "case-history"
    ],
    "isPunishment": true
  },
  {
    "name": "mute",
    "aliases": [
      "timeout",
      "t"
    ],
    "isPunishment": true
  },
  {
    "name": "ping",
    "aliases": []
  },
  {
    "name": "purge",
    "aliases": []
  },
  {
    "name": "quick",
    "aliases": [],
    "feature": "quick_actions"
  },
  {
    "name": "Report Message",
    "aliases": [],
    "feature": "message_reports",
    "menu": "message"
  },
  {
    "name": "reports",
    "aliases": [],
    "feature": "message_reports"
  },
  {
    "name": "request",
    "aliases": [],
    "feature": "ban_requests"
  },
  {
    "name": "search-messages",
    "aliases": [
      "search",
      "find-messages"
    ]
  },
  {
    "name": "unban",
    "aliases": [
      "ub",
      "unbanish"
    ],
    "isPunishment": true
  },
  {
    "name": "unmute",
    "aliases": [
      "untimeout",
      "um",
      "ut"
    ],
    "isPunishment": true
  },
  {
    "name": "update-infraction-expiration",
    "aliases": [
      "infraction-expiration",
      "update-case-expiration",
      "case-expiration",
      "expiration",
      "update-expiration",
      "ue"
    ],
    "isPunishment": true
  },
  {
    "name": "update-infraction-reason",
    "aliases": [
      "infraction-reason",
      "update-case-reason",
      "case-reason",
      "reason",
      "ur"
    ],
    "isPunishment": true
  },
  {
    "name": "warn",
    "aliases": [
      "w"
    ],
    "isPunishment": true
  },
  {
    "name": "massban",
    "aliases": [],
    "isPunishment": true
  },
  {
    "name": "masskick",
    "aliases": [],
    "isPunishment": true
  },
  {
    "name": "massmute",
    "aliases": [],
    "isPunishment": true
  },
  {
    "name": "masswarn",
    "aliases": [],
    "isPunishment": true
  },
  {
    "name": "massunban",
    "aliases": [],
    "isPunishment": true
  },
  {
    "name": "massunmute",
    "aliases": [],
    "isPunishment": true
  },
  {
    "name": "slowmode",
    "aliases": [
      "sm"
    ]
  },
  {
    "name": "lock",
    "aliases": []
  },
  {
    "name": "unlock",
    "aliases": []
  },
  {
    "name": "lockdown",
    "aliases": []
  },
  {
    "name": "note",
    "aliases": [
      "notes"
    ]
  },
  {
    "name": "nickname",
    "aliases": [
      "nick"
    ]
  },
  {
    "name": "avatar",
    "aliases": [
      "av"
    ]
  },
  {
    "name": "userinfo",
    "aliases": [
      "whois",
      "ui"
    ]
  },
  {
    "name": "Punish Author",
    "aliases": [],
    "isPunishment": true,
    "menu": "message"
  },
  {
    "name": "Purge From Here",
    "aliases": [],
    "isOffByDefault": true,
    "menu": "message"
  },
  {
    "name": "Purge User From Here",
    "aliases": [],
    "isOffByDefault": true,
    "menu": "message"
  },
  {
    "name": "Add as Evidence",
    "aliases": [],
    "isPunishment": true,
    "menu": "message"
  },
  {
    "name": "Punish",
    "aliases": [],
    "isPunishment": true,
    "menu": "user"
  },
  {
    "name": "View Infractions",
    "aliases": [],
    "isPunishment": true,
    "menu": "user"
  },
  {
    "name": "User Info",
    "aliases": [],
    "isOffByDefault": true,
    "menu": "user"
  },
  {
    "name": "Add Note",
    "aliases": [],
    "isOffByDefault": true,
    "menu": "user"
  },
  {
    "name": "Request Ban",
    "aliases": [],
    "isOffByDefault": true,
    "feature": "ban_requests",
    "menu": "user"
  }
] as const;

export const RESPONSE_ACTIONS = [
  {
    "id": "report.resolve",
    "label": "Resolve report",
    "description": "Marks the report as handled.",
    "target": "message_report",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "Message reports"
  },
  {
    "id": "report.disregard",
    "label": "Disregard report",
    "description": "Closes the report without action.",
    "target": "message_report",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "Message reports"
  },
  {
    "id": "report.delete_message",
    "label": "Delete reported message",
    "description": "Deletes the message that was reported.",
    "target": "message_report",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "Message reports"
  },
  {
    "id": "report.delete_reference",
    "label": "Delete replied-to message",
    "description": "Deletes the message the reported message replied to.",
    "target": "message_report",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "Message reports"
  },
  {
    "id": "report.warn",
    "label": "Warn reported user",
    "description": "Opens a form to warn the reported user.",
    "target": "message_report",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "Message reports"
  },
  {
    "id": "report.mute",
    "label": "Mute reported user",
    "description": "Opens a form to mute the reported user.",
    "target": "message_report",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "Message reports"
  },
  {
    "id": "report.kick",
    "label": "Kick reported user",
    "description": "Opens a form to kick the reported user.",
    "target": "message_report",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "Message reports"
  },
  {
    "id": "report.ban",
    "label": "Ban reported user",
    "description": "Opens a form to ban the reported user.",
    "target": "message_report",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "Message reports"
  },
  {
    "id": "ban_request.accept",
    "label": "Accept ban request",
    "description": "Bans the user the request is about.",
    "target": "ban_request",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "Ban requests"
  },
  {
    "id": "ban_request.deny",
    "label": "Deny ban request",
    "description": "Turns the request down, asking for a reason when required.",
    "target": "ban_request",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "Ban requests"
  },
  {
    "id": "ban_request.disregard",
    "label": "Disregard ban request",
    "description": "Closes the request without a decision.",
    "target": "ban_request",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "Ban requests"
  },
  {
    "id": "case.confirm",
    "label": "Confirm case",
    "description": "Confirms an AI Auto Moderation case and runs what its flow proposed. A case whose alert can't show everything only deletes.",
    "target": "detection_case",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "AI Auto Moderation"
  },
  {
    "id": "case.dismiss",
    "label": "Mark case as a false positive",
    "description": "Closes the case and undoes what it did where it can.",
    "target": "detection_case",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "AI Auto Moderation"
  },
  {
    "id": "case.delete_messages",
    "label": "Delete flagged messages",
    "description": "Deletes every message the case flagged, as whoever clicked.",
    "target": "detection_case",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "AI Auto Moderation"
  },
  {
    "id": "case.warn",
    "label": "Warn flagged member",
    "description": "Opens a form to warn the case's member as whoever clicked.",
    "target": "detection_case",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "AI Auto Moderation"
  },
  {
    "id": "case.mute",
    "label": "Mute flagged member",
    "description": "Opens a form to mute the case's member as whoever clicked.",
    "target": "detection_case",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "AI Auto Moderation"
  },
  {
    "id": "case.kick",
    "label": "Kick flagged member",
    "description": "Opens a form to kick the case's member as whoever clicked.",
    "target": "detection_case",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "AI Auto Moderation"
  },
  {
    "id": "case.ban",
    "label": "Ban flagged member",
    "description": "Opens a form to ban the case's member as whoever clicked.",
    "target": "detection_case",
    "targetDefaultsToClicker": false,
    "placements": [
      "button",
      "option"
    ],
    "group": "AI Auto Moderation"
  },
  {
    "id": "message.dismiss",
    "label": "Dismiss",
    "description": "Removes the message it's on. Only works on a message only the clicker can see, such as a reply to them.",
    "target": null,
    "targetDefaultsToClicker": false,
    "placements": [
      "button"
    ],
    "group": "Messages"
  },
  {
    "id": "user.info",
    "label": "User info",
    "description": "Shows details about a user. Without a user, shows whoever clicked.",
    "target": "user",
    "targetDefaultsToClicker": true,
    "placements": [
      "button",
      "option"
    ],
    "group": "Users"
  }
] as const;

export const RISK_KINDS = [
  {
    "check": "young_account",
    "kind": "repaint.risk.young_account",
    "label": "Young account"
  },
  {
    "check": "banned_name",
    "kind": "repaint.risk.banned_name",
    "label": "Name like a banned member"
  },
  {
    "check": "quick_return",
    "kind": "repaint.risk.quick_return",
    "label": "Back soon after a kick or ban"
  },
  {
    "check": "linked_banned",
    "kind": "repaint.risk.linked_banned",
    "label": "Linked to a banned account"
  },
  {
    "check": "join_wave",
    "kind": "repaint.risk.join_wave",
    "label": "Join wave"
  },
  {
    "check": "copy_paste",
    "kind": "repaint.risk.copy_paste",
    "label": "Copied messages from new members"
  },
  {
    "check": "mass_mention",
    "kind": "repaint.risk.mass_mention",
    "label": "Mass mention"
  },
  {
    "check": "channel_spike",
    "kind": "repaint.risk.channel_spike",
    "label": "Channel spike"
  },
  {
    "check": "flag_surge",
    "kind": "repaint.risk.flag_surge",
    "label": "Flag surge"
  },
  {
    "check": "hostile_channel",
    "kind": "repaint.risk.hostile_channel",
    "label": "Channel turning hostile"
  },
  {
    "check": "name_rule",
    "kind": "repaint.risk.name_rule",
    "label": "Name filter match"
  },
  {
    "check": "join_screen",
    "kind": "repaint.risk.join_screen",
    "label": "Join protection catch"
  }
] as const;

export const FILTER_BYPASS_KIND = {
  "kind": "repaint.content.filter_bypass",
  "source": "Content",
  "label": "Filter bypass",
  "subjects": [
    "Message",
    "Member"
  ],
  "weight": 100,
  "expiresAfterMs": 86400000
} as const;

export const MODERATION_FALLBACK_KIND = {
  "kind": "repaint.content.openai",
  "source": "Content",
  "label": "OpenAI moderation, while Jev is unavailable",
  "subjects": [
    "Message",
    "Member"
  ],
  "weight": 100,
  "expiresAfterMs": 86400000
} as const;

export const IMAGE_BACKUP_KINDS = [
  {
    "kind": "repaint.content.image_backup",
    "source": "Content",
    "label": "Backup image check",
    "subjects": [
      "Message"
    ],
    "weight": 100,
    "expiresAfterMs": 86400000
  },
  {
    "kind": "repaint.content.image_unchecked",
    "source": "Content",
    "label": "Image that couldn't be checked",
    "subjects": [
      "Message"
    ],
    "weight": 100,
    "expiresAfterMs": 86400000
  }
] as const;

export const CUSTOM_SIGNAL_KIND_PREFIX = "repaint.content.custom." as const;

export const RESERVED_CUSTOM_SIGNAL = {
  "id": "filter_bypass",
  "name": "filter bypass"
} as const;

export const CONTENT_FLOW_ID = "content" as const;

export const CONTENT_FLOW = {
  "id": "content",
  "name": "Content Analysis",
  "enabled": true,
  "listens": {
    "sources": [
      "Content"
    ],
    "kinds": []
  },
  "case_subject": "member",
  "threshold": 100,
  "strong_weight": 60,
  "min_kinds": 2,
  "band_width": 50,
  "on_signal": [],
  "on_review": {
    "confirmed": [],
    "false_positive": []
  },
  "levels": [
    {
      "min_score": 100,
      "review": "manual",
      "steps": [
        {
          "type": "DeleteContent"
        },
        {
          "type": "Notify"
        },
        {
          "type": "Log"
        }
      ]
    }
  ],
  "safety": {
    "min_action_confidence": 0.5,
    "act_on_fallback": false
  },
  "overflow": "expire_oldest"
} as const;

export const SIGNAL_VARIABLES = {
  "signal.kind": {
    "type": "string",
    "description": "The signal's kind.",
    "example": "repaint.content.filter_bypass"
  },
  "signal.source": {
    "type": "string",
    "description": "Where it came from: Content, Risk, Plugin, or Report.",
    "example": "Content"
  },
  "signal.confidence": {
    "type": "number",
    "description": "How sure its source was, from 0 to 1.",
    "example": 0.8
  },
  "signal.fallback": {
    "type": "boolean",
    "description": "Whether a fallback model produced it.",
    "example": true
  },
  "signal.channel_id": {
    "type": "string",
    "description": "Its channel's ID, or empty.",
    "example": "123456789012345678"
  },
  "signal.category_id": {
    "type": "string",
    "description": "The ID of the category above its channel, or empty.",
    "example": ""
  }
} as const;

export const MEMBER_VARIABLES = {
  "member.account_age_hours": {
    "type": "number",
    "description": "How old their account was, in hours.",
    "example": 72
  },
  "member.is_member": {
    "type": "boolean",
    "description": "Whether they were in the server.",
    "example": true
  },
  "member.joined_hours": {
    "type": "number",
    "description": "How long they had been in the server, in hours.",
    "example": 12
  },
  "member.roles": {
    "type": "collection",
    "description": "The IDs of the roles they held.",
    "example": [
      {
        "value": "123456789012345678"
      }
    ],
    "items": {
      "value": {
        "type": "string",
        "description": "The IDs of the roles they held.",
        "example": "123456789012345678"
      }
    }
  },
  "member.active_infractions": {
    "type": "number",
    "description": "Their infractions that hadn't expired.",
    "example": 1
  }
} as const;

export const CASE_VARIABLES = {
  "case.score": {
    "type": "number",
    "description": "The case's score now.",
    "example": 140
  },
  "case.signals": {
    "type": "number",
    "description": "How many signals count.",
    "example": 2
  },
  "case.kinds": {
    "type": "collection",
    "description": "The kinds of signal that count.",
    "example": [
      {
        "value": "repaint.content.filter_bypass"
      }
    ],
    "items": {
      "value": {
        "type": "string",
        "description": "A signal kind.",
        "example": "repaint.content.filter_bypass"
      }
    }
  },
  "case.is_new": {
    "type": "boolean",
    "description": "Whether the case is opening now.",
    "example": true
  }
} as const;

export const SCAN_VARIABLES = {
  "member.account_age_hours": {
    "type": "number",
    "description": "How old their account was, in hours.",
    "example": 72
  },
  "member.is_member": {
    "type": "boolean",
    "description": "Whether they were in the server.",
    "example": true
  },
  "member.joined_hours": {
    "type": "number",
    "description": "How long they had been in the server, in hours.",
    "example": 12
  },
  "member.roles": {
    "type": "collection",
    "description": "The IDs of the roles they held.",
    "example": [
      {
        "value": "123456789012345678"
      }
    ],
    "items": {
      "value": {
        "type": "string",
        "description": "The IDs of the roles they held.",
        "example": "123456789012345678"
      }
    }
  },
  "member.active_infractions": {
    "type": "number",
    "description": "Their infractions that hadn't expired.",
    "example": 1
  },
  "channel.id": {
    "type": "string",
    "description": "The message's channel ID.",
    "example": "123456789012345678"
  },
  "channel.category_id": {
    "type": "string",
    "description": "The ID of the category above it, or empty.",
    "example": ""
  }
} as const;

