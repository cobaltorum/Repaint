import type { ColumnType, Insertable, Selectable, Updateable } from "kysely";
export type Generated<T> =
	T extends ColumnType<infer S, infer I, infer U>
		? ColumnType<S, I | undefined, U>
		: ColumnType<T, T | undefined, T>;
export type Timestamp = ColumnType<Date, Date | string, Date | string>;

import type {
	InfractionAction,
	InfractionFlag,
	BanRequestStatus,
	MessageDeletionSource,
	ReviewReminderKind,
	MessageReportAutoReason,
	MessageReportStatus,
	UsageKind,
	TierGrantSource,
	LimitOverrideSource,
	EvidenceKind,
	CustomCommandRunStatus,
	CustomCommandSessionKind,
	SignalSource,
	DetectionSubjectType,
	DetectionCaseStatus,
	DetectionCloseReason,
	DetectionActorType,
	DetectionCaseEventType,
	DetectionActionType,
	DetectionActionStatus,
	DetectionUndoStatus,
	DetectionGapReason,
	AuditKind,
	AuditActorType,
	ModerationSource,
	DetectionDepartureKind,
	ErasureStatus
} from "./Enums.js";

export type AdaptiveSlowmodeTable = {
	/**
	 * The raised channel.
	 */
	channel_id: string;
	/**
	 * The guild that owns the channel.
	 */
	guild_id: string;
	/**
	 * The slowmode before it was raised, in seconds.
	 */
	original_seconds: number;
	/**
	 * The slowmode Repaint last set, in seconds.
	 */
	current_seconds: number;
	/**
	 * When the channel was first raised.
	 */
	raised_at: Generated<Date>;
	/**
	 * When the slowmode last changed, raised or lowered.
	 */
	changed_at: Generated<Date>;
};
export type AdaptiveSlowmode = Selectable<AdaptiveSlowmodeTable>;
export type NewAdaptiveSlowmode = Insertable<AdaptiveSlowmodeTable>;
export type AdaptiveSlowmodeUpdate = Updateable<AdaptiveSlowmodeTable>;
export type AgeConfirmationTable = {
	user_id: string;
	confirmed_at: Date;
	/**
	 * How it was given, such as "dashboard".
	 */
	method: string;
	/**
	 * The version of the wording confirmed. Changed wording asks again.
	 */
	wording_version: number;
};
export type AgeConfirmation = Selectable<AgeConfirmationTable>;
export type NewAgeConfirmation = Insertable<AgeConfirmationTable>;
export type AgeConfirmationUpdate = Updateable<AgeConfirmationTable>;
export type ApplicationCommandDeploymentTable = {
	application_id: string;
	command_hash: string;
	command_ids: unknown;
	deployed_at: Generated<Date>;
	commands: unknown;
};
export type ApplicationCommandDeployment = Selectable<ApplicationCommandDeploymentTable>;
export type NewApplicationCommandDeployment = Insertable<ApplicationCommandDeploymentTable>;
export type ApplicationCommandDeploymentUpdate = Updateable<ApplicationCommandDeploymentTable>;
export type AuditEntryTable = {
	guild_id: string;
	id: number;
	at: Date;
	kind: AuditKind;
	/**
	 * A code naming the action, which the bot knows and the dashboard words.
	 */
	action: string;
	actor_type: AuditActorType;
	/**
	 * The moderator, flow, or rule, where the actor has an ID.
	 */
	actor_id: string | null;
	/**
	 * The flow's or rule's name as it was then, or the custom command's.
	 */
	actor_name: string | null;
	/**
	 * The member or user it was done to.
	 */
	target_id: string | null;
	channel_id: string | null;
	/**
	 * What it's about: "infraction", "case", "report", or "ban_request", with its ID.
	 */
	reference_type: string | null;
	reference_id: number | null;
	/**
	 * A reason a moderator or the server's settings gave. Never one built from a message.
	 */
	reason: string | null;
	/**
	 * How many messages, channels, or records it covered.
	 */
	count: number | null;
	/**
	 * When what it did ends.
	 */
	until: Date | null;
	/**
	 * A few words of Repaint's own that the action alone doesn't say.
	 */
	note: string | null;
};
export type AuditEntry = Selectable<AuditEntryTable>;
export type NewAuditEntry = Insertable<AuditEntryTable>;
export type AuditEntryUpdate = Updateable<AuditEntryTable>;
export type BanRequestTable = {
	id: number;
	guild_id: string;
	target_id: string;
	requested_by: string;
	requested_at: Generated<Date>;
	expires_at: Date | null;
	reason: string | null;
	status: Generated<BanRequestStatus>;
	review_message_id: string | null;
	review_reason: string | null;
	resolved_by: string | null;
	resolved_at: Date | null;
	target_timed_out: Generated<boolean>;
	infraction_id: number | null;
};
export type BanRequest = Selectable<BanRequestTable>;
export type NewBanRequest = Insertable<BanRequestTable>;
export type BanRequestUpdate = Updateable<BanRequestTable>;
export type BotErrorTable = {
	/**
	 * A deterministic identifier grouping the same failure within one UTC day.
	 */
	id: string;
	/**
	 * The guild that can view this failure.
	 */
	guild_id: string;
	/**
	 * A short explanation of what failed.
	 */
	title: string;
	/**
	 * The cause, without raw exception bodies or credentials.
	 */
	description: string;
	/**
	 * Suggested steps for the server administrator.
	 */
	solution: string;
	/**
	 * The operation Repaint was attempting.
	 */
	operation: string;
	/**
	 * The Discord error code or a known configuration failure code.
	 */
	code: string;
	/**
	 * The affected channel, when known.
	 */
	channel_id: string | null;
	/**
	 * The affected member or user, when known.
	 */
	target_id: string | null;
	/**
	 * The configured response that could not be delivered.
	 */
	response_key: string | null;
	/**
	 * The automod rule that triggered the operation.
	 */
	rule_id: string | null;
	/**
	 * Number of occurrences aggregated into this entry.
	 */
	occurrences: Generated<number>;
	/**
	 * Time of the first occurrence in this group.
	 */
	first_seen_at: Date;
	/**
	 * Time of the most recent occurrence.
	 */
	last_seen_at: Date;
};
export type BotError = Selectable<BotErrorTable>;
export type NewBotError = Insertable<BotErrorTable>;
export type BotErrorUpdate = Updateable<BotErrorTable>;
export type ChannelLockTable = {
	/**
	 * The locked channel.
	 */
	channel_id: string;
	/**
	 * The role whose overwrite the lock changed.
	 */
	role_id: string;
	/**
	 * The guild that owns the channel.
	 */
	guild_id: string;
	/**
	 * The permissions the lock denied that the overwrite did not already deny.
	 */
	denied: string;
	/**
	 * The permissions the overwrite allowed before the lock removed them.
	 */
	allowed: string;
	/**
	 * Whether the lock created the overwrite, so unlocking can delete it once it is empty.
	 */
	created: boolean;
	/**
	 * When the channel was locked.
	 */
	locked_at: Generated<Date>;
};
export type ChannelLock = Selectable<ChannelLockTable>;
export type NewChannelLock = Insertable<ChannelLockTable>;
export type ChannelLockUpdate = Updateable<ChannelLockTable>;
export type ChannelLockExpirationTable = {
	/**
	 * The locked channel.
	 */
	channel_id: string;
	/**
	 * The guild that owns the channel.
	 */
	guild_id: string;
	/**
	 * When the channel is unlocked.
	 */
	expires_at: Date;
};
export type ChannelLockExpiration = Selectable<ChannelLockExpirationTable>;
export type NewChannelLockExpiration = Insertable<ChannelLockExpirationTable>;
export type ChannelLockExpirationUpdate = Updateable<ChannelLockExpirationTable>;
export type ConfigTable = {
	id: string;
	data: unknown;
};
export type Config = Selectable<ConfigTable>;
export type NewConfig = Insertable<ConfigTable>;
export type ConfigUpdate = Updateable<ConfigTable>;
export type CustomCommandRunTable = {
	id: number;
	guild_id: string;
	command_name: string;
	executor_id: string;
	/**
	 * The member's username when it ran.
	 */
	executor_name: string | null;
	channel_id: string;
	status: CustomCommandRunStatus;
	/**
	 * Why the run ended early, when it did.
	 */
	message: string | null;
	/**
	 * The path of the step that ended the run, such as "steps.2.then.0".
	 */
	step_path: string | null;
	steps_run: number;
	duration_ms: number;
	created_at: Generated<Date>;
};
export type CustomCommandRun = Selectable<CustomCommandRunTable>;
export type NewCustomCommandRun = Insertable<CustomCommandRunTable>;
export type CustomCommandRunUpdate = Updateable<CustomCommandRunTable>;
export type CustomCommandSessionTable = {
	id: string;
	guild_id: string;
	command_name: string;
	/**
	 * A hash of the command's definition; a changed command can't continue an old session.
	 */
	definition_hash: string;
	kind: CustomCommandSessionKind;
	/**
	 * The path of the step that paused, such as "steps.4".
	 */
	step_path: string;
	/**
	 * Every variable value at the time it paused.
	 */
	values: unknown;
	executor_id: string;
	channel_id: string;
	/**
	 * The prompt message, when it was sent to a channel.
	 */
	message_id: string | null;
	/**
	 * The only member who may press the prompt's buttons, or null for anyone with access.
	 */
	allowed_user_id: string | null;
	/**
	 * The members who pressed a prompt that takes one press per member.
	 */
	pressed_by: Generated<string[]>;
	/**
	 * When the prompt expires, or when the scheduled steps run.
	 */
	due_at: Date;
	created_at: Generated<Date>;
};
export type CustomCommandSession = Selectable<CustomCommandSessionTable>;
export type NewCustomCommandSession = Insertable<CustomCommandSessionTable>;
export type CustomCommandSessionUpdate = Updateable<CustomCommandSessionTable>;
export type CustomCommandValueTable = {
	guild_id: string;
	/**
	 * The member's ID, or "server" for server-wide values.
	 */
	scope_id: string;
	key: string;
	value: string;
	updated_at: Generated<Date>;
};
export type CustomCommandValue = Selectable<CustomCommandValueTable>;
export type NewCustomCommandValue = Insertable<CustomCommandValueTable>;
export type CustomCommandValueUpdate = Updateable<CustomCommandValueTable>;
export type DetectionAccountLinkTable = {
	guild_id: string;
	id: number;
	/**
	 * The two accounts, the lower ID first, so a pair is kept once.
	 */
	first_id: string;
	second_id: string;
	pattern_id: string;
	pattern_name: string;
	channel_id: string;
	message_id: string;
	created_at: Date;
	size: number;
};
export type DetectionAccountLink = Selectable<DetectionAccountLinkTable>;
export type NewDetectionAccountLink = Insertable<DetectionAccountLinkTable>;
export type DetectionAccountLinkUpdate = Updateable<DetectionAccountLinkTable>;
export type DetectionActionTable = {
	guild_id: string;
	id: number;
	case_id: number;
	flow_id: string;
	/**
	 * The minimum score of the level that decided it.
	 */
	level_score: number;
	/**
	 * Its place in the level's action list, which is the order actions run in.
	 */
	position: number;
	type: DetectionActionType;
	params: unknown;
	status: DetectionActionStatus;
	undo_status: DetectionUndoStatus | null;
	/**
	 * The signals that caused it.
	 */
	signal_ids: number[];
	decided_by_type: DetectionActorType;
	decided_by_id: string | null;
	/**
	 * The infraction the action issued.
	 */
	infraction_id: number | null;
	/**
	 * Why the action or its undo failed, as a short code without raw exception text.
	 */
	error_code: string | null;
	created_at: Date;
	started_at: Date | null;
	completed_at: Date | null;
	/**
	 * The moderator whose review asked for the undo.
	 */
	undo_requested_by: string | null;
	undo_started_at: Date | null;
	undone_at: Date | null;
	size: number;
};
export type DetectionAction = Selectable<DetectionActionTable>;
export type NewDetectionAction = Insertable<DetectionActionTable>;
export type DetectionActionUpdate = Updateable<DetectionActionTable>;
export type DetectionAlertTable = {
	guild_id: string;
	case_id: number;
	channel_id: string;
	/**
	 * The webhook that posted it, which is the only one that can edit it.
	 */
	webhook_id: string;
	message_id: string;
	/**
	 * The band it was posted for. A higher one posts a new alert, with its mentions.
	 */
	band: number;
	/**
	 * Whether it was posted after the case was escalated.
	 */
	is_escalated: Generated<boolean>;
	/**
	 * Whether the message holds flagged text.
	 */
	shows_content: Generated<boolean>;
	/**
	 * Whether its content was removed because its channel stopped being age-restricted.
	 */
	is_redacted: Generated<boolean>;
	updated_at: Date;
};
export type DetectionAlert = Selectable<DetectionAlertTable>;
export type NewDetectionAlert = Insertable<DetectionAlertTable>;
export type DetectionAlertUpdate = Updateable<DetectionAlertTable>;
export type DetectionAlertPauseTable = {
	guild_id: string;
	problem: string;
	paused_at: Date;
	/**
	 * Whether the channel was told.
	 */
	is_noticed: Generated<boolean>;
	/**
	 * The cases whose alerts were missed, each counted once.
	 */
	missed_case_ids: Generated<string[]>;
};
export type DetectionAlertPause = Selectable<DetectionAlertPauseTable>;
export type NewDetectionAlertPause = Insertable<DetectionAlertPauseTable>;
export type DetectionAlertPauseUpdate = Updateable<DetectionAlertPauseTable>;
export type DetectionCaseTable = {
	guild_id: string;
	id: number;
	flow_id: string;
	/**
	 * The flow's name when the case opened.
	 */
	flow_name: string;
	subject_type: DetectionSubjectType;
	subject_id: string;
	/**
	 * The member the case is about, or whose message it is about.
	 */
	member_id: string | null;
	status: Generated<DetectionCaseStatus>;
	score: number;
	peak_score: number;
	/**
	 * The alert band of the current score.
	 */
	band: number;
	/**
	 * The highest band already alerted, so a score that dips and recovers does not alert again.
	 */
	alerted_band: number;
	/**
	 * The minimum score of the highest action level decided, or 0 when none applied.
	 */
	level_score: Generated<number>;
	/**
	 * A level whose conditions couldn't all be read, which never acts by itself.
	 */
	held_level: number | null;
	/**
	 * Whether it never acts or closes by itself: a moderator moved or flagged it, or a step
	 * escalated it.
	 */
	waits_for_review: Generated<boolean>;
	/**
	 * When a flow's step escalated it.
	 */
	escalated_at: Date | null;
	opened_at: Date;
	updated_at: Date;
	/**
	 * When the next counted signal expires and the score must be worked out again.
	 */
	next_expiry_at: Date | null;
	closed_at: Date | null;
	closed_by_type: DetectionActorType | null;
	closed_by_id: string | null;
	close_reason: DetectionCloseReason | null;
	size: number;
};
export type DetectionCase = Selectable<DetectionCaseTable>;
export type NewDetectionCase = Insertable<DetectionCaseTable>;
export type DetectionCaseUpdate = Updateable<DetectionCaseTable>;
export type DetectionCaseEventTable = {
	guild_id: string;
	id: number;
	case_id: number;
	type: DetectionCaseEventType;
	actor_type: DetectionActorType;
	actor_id: string | null;
	/**
	 * The case's status after the entry.
	 */
	status: DetectionCaseStatus;
	/**
	 * The case's score after the entry.
	 */
	score: number;
	band: number;
	data: unknown;
	created_at: Date;
	size: number;
};
export type DetectionCaseEvent = Selectable<DetectionCaseEventTable>;
export type NewDetectionCaseEvent = Insertable<DetectionCaseEventTable>;
export type DetectionCaseEventUpdate = Updateable<DetectionCaseEventTable>;
export type DetectionCaseSignalTable = {
	guild_id: string;
	case_id: number;
	signal_id: number;
	flow_id: string;
	weight: number;
	attached_at: Date;
};
export type DetectionCaseSignal = Selectable<DetectionCaseSignalTable>;
export type NewDetectionCaseSignal = Insertable<DetectionCaseSignalTable>;
export type DetectionCaseSignalUpdate = Updateable<DetectionCaseSignalTable>;
export type DetectionDepartureTable = {
	guild_id: string;
	user_id: string;
	kind: DetectionDepartureKind;
	/**
	 * A banned account's username, display name, and nickname.
	 */
	names: Generated<string[]>;
	avatar: string | null;
	/**
	 * A banned account's avatar reduced to a fingerprint, where avatars are compared.
	 */
	avatar_print: string | null;
	at: Date;
	expires_at: Date;
	size: number;
};
export type DetectionDeparture = Selectable<DetectionDepartureTable>;
export type NewDetectionDeparture = Insertable<DetectionDepartureTable>;
export type DetectionDepartureUpdate = Updateable<DetectionDepartureTable>;
export type DetectionFlowDayTable = {
	guild_id: string;
	flow_id: string;
	day: string;
	/**
	 * The flow's name when last counted, for one since renamed or deleted.
	 */
	flow_name: string;
	/**
	 * Cases opened that day.
	 */
	opened: Generated<number>;
	/**
	 * Cases closed that day, by how.
	 */
	closed_by_itself: Generated<number>;
	confirmed: Generated<number>;
	false_positive: Generated<number>;
	expired: Generated<number>;
	moved: Generated<number>;
	/**
	 * Moderators' verdicts on waiting cases, by how long after opening.
	 */
	reviewed_15m: Generated<number>;
	reviewed_1h: Generated<number>;
	reviewed_6h: Generated<number>;
	reviewed_1d: Generated<number>;
	reviewed_3d: Generated<number>;
	reviewed_later: Generated<number>;
	size: number;
};
export type DetectionFlowDay = Selectable<DetectionFlowDayTable>;
export type NewDetectionFlowDay = Insertable<DetectionFlowDayTable>;
export type DetectionFlowDayUpdate = Updateable<DetectionFlowDayTable>;
export type DetectionGapTable = {
	guild_id: string;
	id: number;
	/**
	 * The signal that reported the gap, when one did.
	 */
	signal_id: number | null;
	producer: string;
	subject_type: DetectionSubjectType;
	subject_id: string;
	member_id: string | null;
	/**
	 * What could not be read, such as "message_media".
	 */
	input: string;
	reason: DetectionGapReason;
	observed_at: Date;
	created_at: Date;
	size: number;
};
export type DetectionGap = Selectable<DetectionGapTable>;
export type NewDetectionGap = Insertable<DetectionGapTable>;
export type DetectionGapUpdate = Updateable<DetectionGapTable>;
export type DetectionKindDayTable = {
	guild_id: string;
	kind: string;
	day: string;
	confirmed: Generated<number>;
	false_positive: Generated<number>;
	size: number;
};
export type DetectionKindDay = Selectable<DetectionKindDayTable>;
export type NewDetectionKindDay = Insertable<DetectionKindDayTable>;
export type DetectionKindDayUpdate = Updateable<DetectionKindDayTable>;
export type DetectionNameTable = {
	guild_id: string;
	id: number;
	member_id: string;
	surface: string;
	value: string;
	value_hash: string;
	first_seen_at: Date;
	size: number;
};
export type DetectionName = Selectable<DetectionNameTable>;
export type NewDetectionName = Insertable<DetectionNameTable>;
export type DetectionNameUpdate = Updateable<DetectionNameTable>;
export type DetectionProfileTable = {
	guild_id: string;
	member_id: string;
	/**
	 * Which key the hashes were made under. Under another they count as none.
	 */
	key_id: string;
	/**
	 * Each switched-on surface's hash.
	 */
	hashes: unknown;
	updated_at: Date;
	size: number;
};
export type DetectionProfile = Selectable<DetectionProfileTable>;
export type NewDetectionProfile = Insertable<DetectionProfileTable>;
export type DetectionProfileUpdate = Updateable<DetectionProfileTable>;
export type DetectionProfileSweepTable = {
	guild_id: string;
	key_id: string;
	/**
	 * The surfaces already taken of every member.
	 */
	taken: string[];
	/**
	 * The surfaces this read takes.
	 */
	reading: string[];
	/**
	 * The last member read.
	 */
	cursor: string;
	started_at: Date;
	finished_at: Date | null;
};
export type DetectionProfileSweep = Selectable<DetectionProfileSweepTable>;
export type NewDetectionProfileSweep = Insertable<DetectionProfileSweepTable>;
export type DetectionProfileSweepUpdate = Updateable<DetectionProfileSweepTable>;
export type DetectionScanBudgetTable = {
	guild_id: string;
	/**
	 * The UTC day, such as "2026-11-29".
	 */
	day: string;
	scans: number;
	/**
	 * How many of them read members' profiles.
	 */
	account_scans: Generated<number>;
};
export type DetectionScanBudget = Selectable<DetectionScanBudgetTable>;
export type NewDetectionScanBudget = Insertable<DetectionScanBudgetTable>;
export type DetectionScanBudgetUpdate = Updateable<DetectionScanBudgetTable>;
export type DetectionSignalTable = {
	guild_id: string;
	id: number;
	source: SignalSource;
	/**
	 * "content", "risk", "report", or "plugin:" and the app's ID. Retry keys are unique per producer.
	 */
	producer: string;
	plugin_app_id: string | null;
	/**
	 * The namespaced kind, such as "repaint.content.category".
	 */
	kind: string;
	subject_type: DetectionSubjectType;
	subject_id: string;
	/**
	 * The member the subject is or belongs to, such as a message's author.
	 */
	member_id: string | null;
	/**
	 * The channel a message subject is in.
	 */
	channel_id: string | null;
	/**
	 * Other subjects the signal points at.
	 */
	related: unknown;
	confidence: number;
	/**
	 * Whether a fallback model produced the result.
	 */
	fallback: Generated<boolean>;
	/**
	 * Structured details that hold no member content.
	 */
	evidence: unknown;
	/**
	 * Content-bearing evidence, such as message text. It follows the age-gate rule.
	 */
	content: unknown | null;
	content_removed_at: Date | null;
	observed_at: Date;
	/**
	 * When the signal stops counting toward a score.
	 */
	expires_at: Date;
	idempotency_key: string | null;
	/**
	 * The version of a plugin's kind the signal was made for.
	 */
	plugin_kind_version: number | null;
	/**
	 * The flows that attached this signal to a case. It never counts for them again.
	 */
	used_by_flows: Generated<string[]>;
	/**
	 * What conditions can read about its member and channel, as they were. Null where nothing
	 * asked.
	 */
	facts: unknown | null;
	/**
	 * Flows it was routed to, which receive it whatever they listen to.
	 */
	routed_to: Generated<string[]>;
	/**
	 * How many times it has been routed.
	 */
	route_hops: Generated<number>;
	created_at: Date;
	/**
	 * The bytes this signal counts toward the guild's detection storage, content included.
	 */
	size: number;
	/**
	 * How many of those bytes are content, freed when the content is removed.
	 */
	content_size: Generated<number>;
};
export type DetectionSignal = Selectable<DetectionSignalTable>;
export type NewDetectionSignal = Insertable<DetectionSignalTable>;
export type DetectionSignalUpdate = Updateable<DetectionSignalTable>;
export type DetectionSkipTable = {
	guild_id: string;
	id: number;
	member_id: string;
	channel_id: string;
	/**
	 * The hour the listed messages were posted in.
	 */
	hour: Date;
	reason: DetectionGapReason;
	/**
	 * Which of those rows this is, as each lists a limited number of messages.
	 */
	part: number;
	message_ids: string[];
	created_at: Date;
	size: number;
};
export type DetectionSkip = Selectable<DetectionSkipTable>;
export type NewDetectionSkip = Insertable<DetectionSkipTable>;
export type DetectionSkipUpdate = Updateable<DetectionSkipTable>;
export type DetectionSkipDayTable = {
	guild_id: string;
	/**
	 * The UTC day, such as "2026-11-29".
	 */
	day: string;
	reason: DetectionGapReason;
	messages: number;
};
export type DetectionSkipDay = Selectable<DetectionSkipDayTable>;
export type NewDetectionSkipDay = Insertable<DetectionSkipDayTable>;
export type DetectionSkipDayUpdate = Updateable<DetectionSkipDayTable>;
export type DetectionSkipTotalTable = {
	guild_id: string;
	bytes: number;
};
export type DetectionSkipTotal = Selectable<DetectionSkipTotalTable>;
export type NewDetectionSkipTotal = Insertable<DetectionSkipTotalTable>;
export type DetectionSkipTotalUpdate = Updateable<DetectionSkipTotalTable>;
export type DetectionTokenBudgetTable = {
	guild_id: string;
	/**
	 * The UTC month, such as "2026-12".
	 */
	month: string;
	tokens: Generated<number>;
	/**
	 * How many Jev requests used them, for each server's average cost a scan.
	 */
	scans: Generated<number>;
	/**
	 * The highest share of the budget the server has been told about: 0, 80 or 100 (percent).
	 */
	notified: Generated<number>;
};
export type DetectionTokenBudget = Selectable<DetectionTokenBudgetTable>;
export type NewDetectionTokenBudget = Insertable<DetectionTokenBudgetTable>;
export type DetectionTokenBudgetUpdate = Updateable<DetectionTokenBudgetTable>;
export type DetectionWithheldValueTable = {
	guild_id: string;
	value_hash: string;
	created_at: Date;
};
export type DetectionWithheldValue = Selectable<DetectionWithheldValueTable>;
export type NewDetectionWithheldValue = Insertable<DetectionWithheldValueTable>;
export type DetectionWithheldValueUpdate = Updateable<DetectionWithheldValueTable>;
export type DevAuditEntryTable = {
	id: Generated<number>;
	/**
	 * The developer's Discord user ID, or null for a sign-in attempt by someone else.
	 */
	actor_id: string | null;
	actor_name: string | null;
	/**
	 * What was done, such as "sql", "tier.set" or "sign_in.failed".
	 */
	action: string;
	/**
	 * The query run, or what changed.
	 */
	detail: string;
	ip: string | null;
	created_at: Generated<Date>;
};
export type DevAuditEntry = Selectable<DevAuditEntryTable>;
export type NewDevAuditEntry = Insertable<DevAuditEntryTable>;
export type DevAuditEntryUpdate = Updateable<DevAuditEntryTable>;
export type ErasureRequestTable = {
	id: Generated<number>;
	/**
	 * The Discord user, as Discord reported them at sign-in.
	 */
	user_id: string;
	username: string;
	/**
	 * What they wrote with the request, if anything.
	 */
	note: string | null;
	status: Generated<ErasureStatus>;
	created_at: Generated<Date>;
	/**
	 * When the law's month to answer runs out.
	 */
	due_at: Date;
	resolved_at: Date | null;
	/**
	 * The developer who resolved it.
	 */
	resolved_by: string | null;
	/**
	 * What was erased, or why it was declined.
	 */
	resolution: string | null;
};
export type ErasureRequest = Selectable<ErasureRequestTable>;
export type NewErasureRequest = Insertable<ErasureRequestTable>;
export type ErasureRequestUpdate = Updateable<ErasureRequestTable>;
export type EvidenceMessageTable = {
	guild_id: string;
	message_id: string;
	channel_id: string;
	/**
	 * The webhook that sent it, the only one that can edit it.
	 */
	webhook_id: string;
	infraction_id: number;
	/**
	 * The files Repaint keeps on it. Ones no evidence lists anymore are deleted.
	 */
	attachment_ids: string[];
	/**
	 * Whether its unlisted files go whatever the server chose, for a person's erasure request.
	 */
	erase: Generated<boolean>;
	/**
	 * How many times in a row deleting its files failed.
	 */
	attempts: Generated<number>;
	/**
	 * When deleting its files may be tried again.
	 */
	retry_at: Generated<Date>;
	created_at: Generated<Date>;
};
export type EvidenceMessage = Selectable<EvidenceMessageTable>;
export type NewEvidenceMessage = Insertable<EvidenceMessageTable>;
export type EvidenceMessageUpdate = Updateable<EvidenceMessageTable>;
export type GuildApplicationCommandDeploymentTable = {
	application_id: string;
	guild_id: string;
	command_hash: string;
	command_ids: unknown;
	deployed_at: Generated<Date>;
	commands: unknown;
};
export type GuildApplicationCommandDeployment = Selectable<GuildApplicationCommandDeploymentTable>;
export type NewGuildApplicationCommandDeployment =
	Insertable<GuildApplicationCommandDeploymentTable>;
export type GuildApplicationCommandDeploymentUpdate =
	Updateable<GuildApplicationCommandDeploymentTable>;
export type GuildStorageUsageTable = {
	guild_id: string;
	kind: UsageKind;
	bytes: Generated<string>;
};
export type GuildStorageUsage = Selectable<GuildStorageUsageTable>;
export type NewGuildStorageUsage = Insertable<GuildStorageUsageTable>;
export type GuildStorageUsageUpdate = Updateable<GuildStorageUsageTable>;
export type HighlightTable = {
	user_id: string;
	guild_id: string;
	patterns: Generated<string[]>;
	user_blacklist: Generated<string[]>;
};
export type Highlight = Selectable<HighlightTable>;
export type NewHighlight = Insertable<HighlightTable>;
export type HighlightUpdate = Updateable<HighlightTable>;
export type HighlightChannelScopeTable = {
	user_id: string;
	guild_id: string;
	channel_id: string;
	type: number;
};
export type HighlightChannelScope = Selectable<HighlightChannelScopeTable>;
export type NewHighlightChannelScope = Insertable<HighlightChannelScopeTable>;
export type HighlightChannelScopeUpdate = Updateable<HighlightChannelScopeTable>;
export type IdCounterTable = {
	guild_id: string;
	/**
	 * The table the IDs are for.
	 */
	kind: string;
	value: number;
};
export type IdCounter = Selectable<IdCounterTable>;
export type NewIdCounter = Insertable<IdCounterTable>;
export type IdCounterUpdate = Updateable<IdCounterTable>;
export type InfractionTable = {
	id: number;
	audit_log_id: string | null;
	guild_id: string;
	target_id: string;
	executor_id: string;
	created_at: Generated<Date>;
	expires_at: Date | null;
	action: Generated<InfractionAction>;
	flag: InfractionFlag | null;
	reason: string | null;
	threshold_key: string | null;
	threshold_basis: unknown | null;
	log_message_url: string | null;
	log_copy_urls: Generated<string[]>;
};
export type Infraction = Selectable<InfractionTable>;
export type NewInfraction = Insertable<InfractionTable>;
export type InfractionUpdate = Updateable<InfractionTable>;
export type InfractionEvidenceTable = {
	/**
	 * A snowflake generated when the evidence is added.
	 */
	id: number;
	guild_id: string;
	infraction_id: number;
	/**
	 * The moderator who added it.
	 */
	author_id: string;
	kind: EvidenceKind;
	/**
	 * An http(s) URL for a link, the text itself, or a link to the message holding the files.
	 */
	content: string;
	/**
	 * The evidence channel's message holding its files.
	 */
	message_id: string | null;
	/**
	 * Which of that message's files are this evidence's.
	 */
	attachment_ids: Generated<string[]>;
	created_at: Generated<Date>;
};
export type InfractionEvidence = Selectable<InfractionEvidenceTable>;
export type NewInfractionEvidence = Insertable<InfractionEvidenceTable>;
export type InfractionEvidenceUpdate = Updateable<InfractionEvidenceTable>;
export type InfractionRemovalJobTable = {
	id: number;
	guild_id: string;
	target_id: string;
	expires_at: Date;
	infraction_id: number;
	infraction_action: InfractionAction;
};
export type InfractionRemovalJob = Selectable<InfractionRemovalJobTable>;
export type NewInfractionRemovalJob = Insertable<InfractionRemovalJobTable>;
export type InfractionRemovalJobUpdate = Updateable<InfractionRemovalJobTable>;
export type LimitOverrideTable = {
	id: Generated<number>;
	guild_id: string;
	/**
	 * The limit's key, such as "transcript_storage_bytes".
	 */
	key: string;
	/**
	 * The limit's value while the override lasts.
	 */
	value: number;
	source: LimitOverrideSource;
	/**
	 * The developer who set it.
	 */
	created_by: string;
	note: string | null;
	created_at: Generated<Date>;
	/**
	 * When the override ends, or null when it's permanent.
	 */
	expires_at: Date | null;
	revoked_at: Date | null;
};
export type LimitOverride = Selectable<LimitOverrideTable>;
export type NewLimitOverride = Insertable<LimitOverrideTable>;
export type LimitOverrideUpdate = Updateable<LimitOverrideTable>;
export type LockdownExpirationTable = {
	/**
	 * The guild in lockdown.
	 */
	guild_id: string;
	/**
	 * The channel the lockdown was started from, where its end is announced.
	 */
	starting_channel_id: string;
	/**
	 * When the lockdown ends.
	 */
	expires_at: Date;
};
export type LockdownExpiration = Selectable<LockdownExpirationTable>;
export type NewLockdownExpiration = Insertable<LockdownExpirationTable>;
export type LockdownExpirationUpdate = Updateable<LockdownExpirationTable>;
export type MessageReportTable = {
	id: number;
	guild_id: string;
	message_id: string;
	channel_id: string;
	author_id: string;
	message_url: string;
	message_content: string | null;
	attachment_urls: Generated<string[]>;
	message_created_at: Date;
	/**
	 * The latest edit while the report waited. message_content keeps what was reported.
	 */
	message_edited_content: string | null;
	message_edited_at: Date | null;
	reference_id: string | null;
	reference_channel_id: string | null;
	reference_author_id: string | null;
	reference_url: string | null;
	reference_content: string | null;
	reference_attachment_urls: Generated<string[]>;
	reference_created_at: Date | null;
	reported_by: string;
	additional_reporters: Generated<string[]>;
	report_reason: string | null;
	reported_at: Generated<Date>;
	auto_disregard_at: Date | null;
	/**
	 * Why Repaint closed it by itself. Null for a moderator's review, and for reports from before this.
	 */
	auto_reason: MessageReportAutoReason | null;
	status: Generated<MessageReportStatus>;
	review_message_id: string | null;
	review_channel_id: string | null;
	message_deleted: Generated<boolean>;
	message_deleted_by: string | null;
	/**
	 * How the reported message was deleted. Null for reports from before this was recorded.
	 */
	message_deleted_source: MessageDeletionSource | null;
	reference_deleted: Generated<boolean>;
	reference_deleted_by: string | null;
	/**
	 * How the message it replies to was deleted. Null for reports from before this was recorded.
	 */
	reference_deleted_source: MessageDeletionSource | null;
	resolved_by: string | null;
	resolved_at: Date | null;
};
export type MessageReport = Selectable<MessageReportTable>;
export type NewMessageReport = Insertable<MessageReportTable>;
export type MessageReportUpdate = Updateable<MessageReportTable>;
export type ModerationDayTable = {
	guild_id: string;
	/**
	 * The UTC day, such as "2026-12-15".
	 */
	day: string;
	/**
	 * Who did it, or empty for automatic actions, which are counted together.
	 */
	moderator_id: string;
	/**
	 * The audit log's code for the action.
	 */
	action: string;
	source: ModerationSource;
	count: number;
};
export type ModerationDay = Selectable<ModerationDayTable>;
export type NewModerationDay = Insertable<ModerationDayTable>;
export type ModerationDayUpdate = Updateable<ModerationDayTable>;
export type ModeratorNoteTable = {
	/**
	 * A snowflake generated when the note is created.
	 */
	id: number;
	/**
	 * The guild the note belongs to.
	 */
	guild_id: string;
	/**
	 * The user the note is about.
	 */
	target_id: string;
	/**
	 * The moderator who wrote the note.
	 */
	author_id: string;
	/**
	 * The note's text.
	 */
	content: string;
	/**
	 * When the note was written.
	 */
	created_at: Generated<Date>;
	/**
	 * When the note was last edited, or null when it never was.
	 */
	updated_at: Date | null;
};
export type ModeratorNote = Selectable<ModeratorNoteTable>;
export type NewModeratorNote = Insertable<ModeratorNoteTable>;
export type ModeratorNoteUpdate = Updateable<ModeratorNoteTable>;
export type PluginAppStateTable = {
	guild_id: string;
	app_id: string;
	heard_at: Date;
	signal_at: Date | null;
	/**
	 * The UTC day the counts are for, such as "2026-12-05".
	 */
	day: string;
	accepted: Generated<number>;
	refused: Generated<number>;
};
export type PluginAppState = Selectable<PluginAppStateTable>;
export type NewPluginAppState = Insertable<PluginAppStateTable>;
export type PluginAppStateUpdate = Updateable<PluginAppStateTable>;
export type PluginKeyTable = {
	guild_id: string;
	id: string;
	app_id: string;
	name: string;
	secret_hash: string;
	/**
	 * The only kinds it may send. Empty allows all the app declares.
	 */
	kinds: Generated<string[]>;
	/**
	 * Its own limit, no higher than the server's. Null takes the server's.
	 */
	requests_per_minute: number | null;
	created_at: Date;
	created_by: string;
	/**
	 * When it stops working, as set when it was rotated.
	 */
	expires_at: Date | null;
	revoked_at: Date | null;
	last_used_at: Date | null;
	last_ip: string | null;
};
export type PluginKey = Selectable<PluginKeyTable>;
export type NewPluginKey = Insertable<PluginKeyTable>;
export type PluginKeyUpdate = Updateable<PluginKeyTable>;
export type PluginKindVersionTable = {
	guild_id: string;
	app_id: string;
	kind: string;
	version: number;
	/**
	 * The declaration: its label, display line, fields, and suggestions.
	 */
	declaration: unknown;
	declared_at: Date;
	/**
	 * When a newer version or a manifest without the kind replaced it. Signals made for it are
	 * still accepted for a while.
	 */
	superseded_at: Date | null;
};
export type PluginKindVersion = Selectable<PluginKindVersionTable>;
export type NewPluginKindVersion = Insertable<PluginKindVersionTable>;
export type PluginKindVersionUpdate = Updateable<PluginKindVersionTable>;
export type PluginNoticeTable = {
	guild_id: string;
	app_id: string;
	/**
	 * The history entry's ID, which later changes' come after.
	 */
	id: number;
	payload: unknown;
	attempts: number;
	next_at: Date;
	created_at: Date;
};
export type PluginNotice = Selectable<PluginNoticeTable>;
export type NewPluginNotice = Insertable<PluginNoticeTable>;
export type PluginNoticeUpdate = Updateable<PluginNoticeTable>;
export type PluginWebhookTable = {
	guild_id: string;
	app_id: string;
	url: string;
	secret: string;
	set_at: Date;
	set_by: string;
	delivered_at: Date | null;
	failed_at: Date | null;
	/**
	 * A short code of why the last delivery failed.
	 */
	failure: string | null;
	/**
	 * Whether its failing is in the Error Log since the last success.
	 */
	is_reported: Generated<boolean>;
};
export type PluginWebhook = Selectable<PluginWebhookTable>;
export type NewPluginWebhook = Insertable<PluginWebhookTable>;
export type PluginWebhookUpdate = Updateable<PluginWebhookTable>;
export type QuickMuteTable = {
	user_id: string;
	guild_id: string;
	reaction: string;
	duration_ms: string;
	reason: string;
	purge_amount: Generated<number>;
};
export type QuickMute = Selectable<QuickMuteTable>;
export type NewQuickMute = Insertable<QuickMuteTable>;
export type QuickMuteUpdate = Updateable<QuickMuteTable>;
export type QuickPurgeTable = {
	user_id: string;
	guild_id: string;
	reaction: string;
	purge_amount: number;
};
export type QuickPurge = Selectable<QuickPurgeTable>;
export type NewQuickPurge = Insertable<QuickPurgeTable>;
export type QuickPurgeUpdate = Updateable<QuickPurgeTable>;
export type ReviewReminderTable = {
	/**
	 * The server.
	 */
	guild_id: string;
	/**
	 * The feature the reminder is for.
	 */
	kind: ReviewReminderKind;
	/**
	 * When the last reminder was claimed for sending.
	 */
	sent_at: Date;
};
export type ReviewReminder = Selectable<ReviewReminderTable>;
export type NewReviewReminder = Insertable<ReviewReminderTable>;
export type ReviewReminderUpdate = Updateable<ReviewReminderTable>;
export type ServerMigrationTable = {
	guild_id: string;
	/**
	 * Every permission override the server had, with each command's name. A null name is for the whole app.
	 */
	permissions: unknown;
	/**
	 * Whether Repaint ignores the server until its permissions are set again.
	 */
	locked: boolean;
	imported_at: Generated<Date>;
	/**
	 * Who set the permissions again.
	 */
	synced_by: string | null;
	synced_at: Date | null;
};
export type ServerMigration = Selectable<ServerMigrationTable>;
export type NewServerMigration = Insertable<ServerMigrationTable>;
export type ServerMigrationUpdate = Updateable<ServerMigrationTable>;
export type ThresholdRunTable = {
	id: Generated<number>;
	guild_id: string;
	target_id: string;
	threshold_id: string;
	created_at: Generated<Date>;
};
export type ThresholdRun = Selectable<ThresholdRunTable>;
export type NewThresholdRun = Insertable<ThresholdRunTable>;
export type ThresholdRunUpdate = Updateable<ThresholdRunTable>;
export type TierGrantTable = {
	id: number;
	guild_id: string;
	/**
	 * The tier's ID.
	 */
	tier: number;
	source: TierGrantSource;
	/**
	 * The key redeemed, when the grant came from one.
	 */
	key_id: number | null;
	/**
	 * The developer who set the tier, or the member who redeemed the key.
	 */
	granted_by: string;
	note: string | null;
	created_at: Generated<Date>;
	/**
	 * When the grant ends, or null when it's permanent.
	 */
	expires_at: Date | null;
	revoked_at: Date | null;
};
export type TierGrant = Selectable<TierGrantTable>;
export type NewTierGrant = Insertable<TierGrantTable>;
export type TierGrantUpdate = Updateable<TierGrantTable>;
export type TierKeyTable = {
	id: Generated<number>;
	/**
	 * SHA-256 of the normalized key, as hex.
	 */
	code_hash: string;
	/**
	 * The tier's ID.
	 */
	tier: number;
	/**
	 * How long the grant lasts after redemption, or null for a permanent grant.
	 */
	grant_duration_ms: string | null;
	max_redemptions: Generated<number>;
	redemption_count: Generated<number>;
	created_by: string;
	note: string | null;
	created_at: Generated<Date>;
	/**
	 * After this time the key can no longer be redeemed.
	 */
	redeemable_until: Date | null;
	revoked_at: Date | null;
};
export type TierKey = Selectable<TierKeyTable>;
export type NewTierKey = Insertable<TierKeyTable>;
export type TierKeyUpdate = Updateable<TierKeyTable>;
export type TranscriptTable = {
	/**
	 * A random identifier; the decryption key is never stored here.
	 */
	id: string;
	/**
	 * The guild that created this encrypted transcript.
	 */
	guild_id: string;
	/**
	 * Nonce, encrypted compressed JSON, and authentication tag.
	 */
	payload: Buffer;
	/**
	 * When the snapshot was generated.
	 */
	created_at: Generated<Date>;
	/**
	 * Retrieval stops at this time even before the cleanup job runs. Null means the transcript has no time
	 * limit and stays until storage cleanup removes it.
	 */
	expires_at: Date | null;
	/**
	 * The payload's size in bytes, counted toward the guild's transcript storage quota.
	 */
	size: Generated<number>;
};
export type Transcript = Selectable<TranscriptTable>;
export type NewTranscript = Insertable<TranscriptTable>;
export type TranscriptUpdate = Updateable<TranscriptTable>;
export type TranscriptMediaTable = {
	/**
	 * The guild ID and attachment ID, joined by a colon.
	 */
	id: string;
	/**
	 * The guild whose media quota this counts toward.
	 */
	guild_id: string;
	/**
	 * The object's key in R2.
	 */
	r2_key: string;
	/**
	 * The object's size in bytes.
	 */
	size: string;
	/**
	 * The object's media type, when Discord gave one.
	 */
	content_type: string | null;
	/**
	 * The attachment's size before it was cut down to fit the guild's limit, or null when it wasn't.
	 */
	original_size: string | null;
	/**
	 * How many seconds of a trimmed video or audio file were kept.
	 */
	kept_seconds: number | null;
	/**
	 * How long the trimmed video or audio file was, in seconds, when known.
	 */
	duration_seconds: number | null;
	/**
	 * When the media was saved.
	 */
	created_at: Generated<Date>;
};
export type TranscriptMedia = Selectable<TranscriptMediaTable>;
export type NewTranscriptMedia = Insertable<TranscriptMediaTable>;
export type TranscriptMediaUpdate = Updateable<TranscriptMediaTable>;
export type TranscriptMediaReferenceTable = {
	transcript_id: string;
	media_id: string;
};
export type TranscriptMediaReference = Selectable<TranscriptMediaReferenceTable>;
export type NewTranscriptMediaReference = Insertable<TranscriptMediaReferenceTable>;
export type TranscriptMediaReferenceUpdate = Updateable<TranscriptMediaReferenceTable>;
export type UserConfigTable = {
	id: string;
	data: unknown;
};
export type UserConfig = Selectable<UserConfigTable>;
export type NewUserConfig = Insertable<UserConfigTable>;
export type UserConfigUpdate = Updateable<UserConfigTable>;
export type DB = {
	AdaptiveSlowmode: AdaptiveSlowmodeTable;
	AgeConfirmation: AgeConfirmationTable;
	ApplicationCommandDeployment: ApplicationCommandDeploymentTable;
	AuditEntry: AuditEntryTable;
	BanRequest: BanRequestTable;
	BotError: BotErrorTable;
	ChannelLock: ChannelLockTable;
	ChannelLockExpiration: ChannelLockExpirationTable;
	Config: ConfigTable;
	CustomCommandRun: CustomCommandRunTable;
	CustomCommandSession: CustomCommandSessionTable;
	CustomCommandValue: CustomCommandValueTable;
	DetectionAccountLink: DetectionAccountLinkTable;
	DetectionAction: DetectionActionTable;
	DetectionAlert: DetectionAlertTable;
	DetectionAlertPause: DetectionAlertPauseTable;
	DetectionCase: DetectionCaseTable;
	DetectionCaseEvent: DetectionCaseEventTable;
	DetectionCaseSignal: DetectionCaseSignalTable;
	DetectionDeparture: DetectionDepartureTable;
	DetectionFlowDay: DetectionFlowDayTable;
	DetectionGap: DetectionGapTable;
	DetectionKindDay: DetectionKindDayTable;
	DetectionName: DetectionNameTable;
	DetectionProfile: DetectionProfileTable;
	DetectionProfileSweep: DetectionProfileSweepTable;
	DetectionScanBudget: DetectionScanBudgetTable;
	DetectionSignal: DetectionSignalTable;
	DetectionSkip: DetectionSkipTable;
	DetectionSkipDay: DetectionSkipDayTable;
	DetectionSkipTotal: DetectionSkipTotalTable;
	DetectionTokenBudget: DetectionTokenBudgetTable;
	DetectionWithheldValue: DetectionWithheldValueTable;
	DevAuditEntry: DevAuditEntryTable;
	ErasureRequest: ErasureRequestTable;
	EvidenceMessage: EvidenceMessageTable;
	GuildApplicationCommandDeployment: GuildApplicationCommandDeploymentTable;
	GuildStorageUsage: GuildStorageUsageTable;
	Highlight: HighlightTable;
	HighlightChannelScope: HighlightChannelScopeTable;
	IdCounter: IdCounterTable;
	Infraction: InfractionTable;
	InfractionEvidence: InfractionEvidenceTable;
	InfractionRemovalJob: InfractionRemovalJobTable;
	LimitOverride: LimitOverrideTable;
	LockdownExpiration: LockdownExpirationTable;
	MessageReport: MessageReportTable;
	ModerationDay: ModerationDayTable;
	ModeratorNote: ModeratorNoteTable;
	PluginAppState: PluginAppStateTable;
	PluginKey: PluginKeyTable;
	PluginKindVersion: PluginKindVersionTable;
	PluginNotice: PluginNoticeTable;
	PluginWebhook: PluginWebhookTable;
	QuickMute: QuickMuteTable;
	QuickPurge: QuickPurgeTable;
	ReviewReminder: ReviewReminderTable;
	ServerMigration: ServerMigrationTable;
	ThresholdRun: ThresholdRunTable;
	TierGrant: TierGrantTable;
	TierKey: TierKeyTable;
	Transcript: TranscriptTable;
	TranscriptMedia: TranscriptMediaTable;
	TranscriptMediaReference: TranscriptMediaReferenceTable;
	UserConfig: UserConfigTable;
};
