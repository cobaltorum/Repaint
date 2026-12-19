-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "InfractionAction" AS ENUM ('Warn', 'Mute', 'Kick', 'Ban', 'Unmute', 'Unban');

-- CreateEnum
CREATE TYPE "InfractionFlag" AS ENUM ('Automatic', 'Native', 'Quick');

-- CreateEnum
CREATE TYPE "BanRequestStatus" AS ENUM ('Pending', 'Accepted', 'Denied', 'Disregarded', 'Resolved');

-- CreateEnum
CREATE TYPE "MessageDeletionSource" AS ENUM ('Repaint', 'Reviewer', 'Moderator', 'Bot', 'Ban', 'Author', 'Unknown');

-- CreateEnum
CREATE TYPE "ReviewReminderKind" AS ENUM ('MessageReports', 'BanRequests');

-- CreateEnum
CREATE TYPE "MessageReportAutoReason" AS ENUM ('AuthorBanned', 'MessageDeleted', 'Expired');

-- CreateEnum
CREATE TYPE "MessageReportStatus" AS ENUM ('Pending', 'Resolved', 'Disregarded', 'AutoResolved', 'AutoDisregarded');

-- CreateEnum
CREATE TYPE "UsageKind" AS ENUM ('Transcripts', 'Media', 'Detection');

-- CreateEnum
CREATE TYPE "TierGrantSource" AS ENUM ('Key', 'Manual');

-- CreateEnum
CREATE TYPE "EvidenceKind" AS ENUM ('Link', 'Text');

-- CreateEnum
CREATE TYPE "CustomCommandRunStatus" AS ENUM ('Completed', 'Failed', 'CooledDown', 'Denied', 'InvalidArguments', 'Errored', 'Paused');

-- CreateEnum
CREATE TYPE "CustomCommandSessionKind" AS ENUM ('Prompt', 'Schedule');

-- CreateEnum
CREATE TYPE "SignalSource" AS ENUM ('Content', 'Risk', 'Report', 'Plugin');

-- CreateEnum
CREATE TYPE "DetectionSubjectType" AS ENUM ('Member', 'Message', 'Channel', 'Server');

-- CreateEnum
CREATE TYPE "DetectionCaseStatus" AS ENUM ('Open', 'Confirmed', 'Dismissed', 'AutoResolved', 'Expired');

-- CreateEnum
CREATE TYPE "DetectionCloseReason" AS ENUM ('Reviewed', 'FlowPolicy', 'OverflowClosed', 'OverflowExpired', 'AgeLimit', 'ClosedByStep', 'Routed');

-- CreateEnum
CREATE TYPE "DetectionActorType" AS ENUM ('Moderator', 'Flow', 'Plugin', 'System');

-- CreateEnum
CREATE TYPE "DetectionCaseEventType" AS ENUM ('Opened', 'SignalAttached', 'SignalsExpired', 'BandRaised', 'CoverageGap', 'ActionsDecided', 'ActionCompleted', 'ActionUndone', 'StatusChanged', 'ModeratorAction', 'Escalated', 'Moved', 'MoveRefused');

-- CreateEnum
CREATE TYPE "DetectionActionType" AS ENUM ('DeleteContent', 'Infraction', 'Escalate', 'Route', 'Notify', 'Log', 'AskJev');

-- CreateEnum
CREATE TYPE "DetectionActionStatus" AS ENUM ('Proposed', 'Pending', 'Running', 'Succeeded', 'Failed', 'Cancelled');

-- CreateEnum
CREATE TYPE "DetectionUndoStatus" AS ENUM ('Pending', 'Running', 'Succeeded', 'Skipped', 'Failed');

-- CreateEnum
CREATE TYPE "DetectionGapReason" AS ENUM ('Timeout', 'Unavailable', 'MissingPermission', 'OverBudget', 'Unsupported', 'StorageFull', 'Failed', 'Conditional', 'NotEscalated', 'SampledOut');

-- CreateEnum
CREATE TYPE "AuditKind" AS ENUM ('Punishment', 'Deletion', 'Review', 'Lock', 'Change');

-- CreateEnum
CREATE TYPE "AuditActorType" AS ENUM ('Moderator', 'Flow', 'Automod', 'Threshold', 'JoinProtection', 'Repaint');

-- CreateEnum
CREATE TYPE "DetectionDepartureKind" AS ENUM ('Banned', 'Unbanned', 'Kicked');

-- CreateEnum
CREATE TYPE "ErasureStatus" AS ENUM ('Pending', 'Completed', 'Declined');

-- CreateTable
CREATE TABLE "BotError" (
    "id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "solution" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "channel_id" TEXT,
    "target_id" TEXT,
    "response_key" TEXT,
    "rule_id" TEXT,
    "occurrences" INTEGER NOT NULL DEFAULT 1,
    "first_seen_at" TIMESTAMPTZ(3) NOT NULL,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BotError_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Config" (
    "id" TEXT NOT NULL,
    "data" JSONB NOT NULL,

    CONSTRAINT "Config_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgeConfirmation" (
    "user_id" TEXT NOT NULL,
    "confirmed_at" TIMESTAMPTZ(3) NOT NULL,
    "method" TEXT NOT NULL,
    "wording_version" INTEGER NOT NULL,

    CONSTRAINT "AgeConfirmation_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "UserConfig" (
    "id" TEXT NOT NULL,
    "data" JSONB NOT NULL,

    CONSTRAINT "UserConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApplicationCommandDeployment" (
    "application_id" TEXT NOT NULL,
    "command_hash" TEXT NOT NULL,
    "command_ids" JSONB NOT NULL,
    "deployed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "commands" JSONB NOT NULL,

    CONSTRAINT "ApplicationCommandDeployment_pkey" PRIMARY KEY ("application_id")
);

-- CreateTable
CREATE TABLE "GuildApplicationCommandDeployment" (
    "application_id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "command_hash" TEXT NOT NULL,
    "command_ids" JSONB NOT NULL,
    "deployed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "commands" JSONB NOT NULL,

    CONSTRAINT "GuildApplicationCommandDeployment_pkey" PRIMARY KEY ("application_id","guild_id")
);

-- CreateTable
CREATE TABLE "Transcript" (
    "id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "payload" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3),
    "size" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "Transcript_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TranscriptMedia" (
    "id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "r2_key" TEXT NOT NULL,
    "size" BIGINT NOT NULL,
    "content_type" TEXT,
    "original_size" BIGINT,
    "kept_seconds" DOUBLE PRECISION,
    "duration_seconds" DOUBLE PRECISION,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TranscriptMedia_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TranscriptMediaReference" (
    "transcript_id" TEXT NOT NULL,
    "media_id" TEXT NOT NULL,

    CONSTRAINT "TranscriptMediaReference_pkey" PRIMARY KEY ("transcript_id","media_id")
);

-- CreateTable
CREATE TABLE "GuildStorageUsage" (
    "guild_id" TEXT NOT NULL,
    "kind" "UsageKind" NOT NULL,
    "bytes" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "GuildStorageUsage_pkey" PRIMARY KEY ("guild_id","kind")
);

-- CreateTable
CREATE TABLE "TierGrant" (
    "id" INTEGER NOT NULL,
    "guild_id" TEXT NOT NULL,
    "tier" INTEGER NOT NULL,
    "source" "TierGrantSource" NOT NULL,
    "key_id" INTEGER,
    "granted_by" TEXT NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "TierGrant_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "TierKey" (
    "id" SERIAL NOT NULL,
    "code_hash" TEXT NOT NULL,
    "tier" INTEGER NOT NULL,
    "grant_duration_ms" BIGINT,
    "max_redemptions" INTEGER NOT NULL DEFAULT 1,
    "redemption_count" INTEGER NOT NULL DEFAULT 0,
    "created_by" TEXT NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "redeemable_until" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "TierKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChannelLock" (
    "channel_id" TEXT NOT NULL,
    "role_id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "denied" BIGINT NOT NULL,
    "allowed" BIGINT NOT NULL,
    "created" BOOLEAN NOT NULL,
    "locked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChannelLock_pkey" PRIMARY KEY ("channel_id","role_id")
);

-- CreateTable
CREATE TABLE "ReviewReminder" (
    "guild_id" TEXT NOT NULL,
    "kind" "ReviewReminderKind" NOT NULL,
    "sent_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ReviewReminder_pkey" PRIMARY KEY ("guild_id","kind")
);

-- CreateTable
CREATE TABLE "AdaptiveSlowmode" (
    "channel_id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "original_seconds" INTEGER NOT NULL,
    "current_seconds" INTEGER NOT NULL,
    "raised_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "changed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdaptiveSlowmode_pkey" PRIMARY KEY ("channel_id")
);

-- CreateTable
CREATE TABLE "ChannelLockExpiration" (
    "channel_id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ChannelLockExpiration_pkey" PRIMARY KEY ("channel_id")
);

-- CreateTable
CREATE TABLE "LockdownExpiration" (
    "guild_id" TEXT NOT NULL,
    "starting_channel_id" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "LockdownExpiration_pkey" PRIMARY KEY ("guild_id")
);

-- CreateTable
CREATE TABLE "Highlight" (
    "user_id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "patterns" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "user_blacklist" TEXT[] DEFAULT ARRAY[]::TEXT[],

    CONSTRAINT "Highlight_pkey" PRIMARY KEY ("user_id","guild_id")
);

-- CreateTable
CREATE TABLE "HighlightChannelScope" (
    "user_id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "channel_id" TEXT NOT NULL,
    "type" INTEGER NOT NULL,

    CONSTRAINT "HighlightChannelScope_pkey" PRIMARY KEY ("user_id","guild_id","channel_id")
);

-- CreateTable
CREATE TABLE "QuickMute" (
    "user_id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "reaction" TEXT NOT NULL,
    "duration_ms" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "purge_amount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "QuickMute_pkey" PRIMARY KEY ("user_id","guild_id","reaction")
);

-- CreateTable
CREATE TABLE "QuickPurge" (
    "user_id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "reaction" TEXT NOT NULL,
    "purge_amount" INTEGER NOT NULL,

    CONSTRAINT "QuickPurge_pkey" PRIMARY KEY ("user_id","guild_id","reaction")
);

-- CreateTable
CREATE TABLE "Infraction" (
    "id" INTEGER NOT NULL,
    "audit_log_id" TEXT,
    "guild_id" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "executor_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3),
    "action" "InfractionAction" NOT NULL DEFAULT 'Warn',
    "flag" "InfractionFlag",
    "reason" TEXT,
    "threshold_key" TEXT,
    "threshold_basis" JSONB,
    "log_message_url" TEXT,

    CONSTRAINT "Infraction_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "InfractionEvidence" (
    "id" INTEGER NOT NULL,
    "guild_id" TEXT NOT NULL,
    "infraction_id" INTEGER NOT NULL,
    "author_id" TEXT NOT NULL,
    "kind" "EvidenceKind" NOT NULL,
    "content" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InfractionEvidence_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "InfractionRemovalJob" (
    "id" INTEGER NOT NULL,
    "guild_id" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "infraction_id" INTEGER NOT NULL,
    "infraction_action" "InfractionAction" NOT NULL,

    CONSTRAINT "InfractionRemovalJob_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "ModeratorNote" (
    "id" INTEGER NOT NULL,
    "guild_id" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "author_id" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3),

    CONSTRAINT "ModeratorNote_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "BanRequest" (
    "id" INTEGER NOT NULL,
    "guild_id" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "requested_by" TEXT NOT NULL,
    "requested_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3),
    "reason" TEXT,
    "status" "BanRequestStatus" NOT NULL DEFAULT 'Pending',
    "review_message_id" TEXT,
    "review_reason" TEXT,
    "resolved_by" TEXT,
    "resolved_at" TIMESTAMPTZ(3),
    "target_timed_out" BOOLEAN NOT NULL DEFAULT false,
    "infraction_id" INTEGER,

    CONSTRAINT "BanRequest_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "MessageReport" (
    "id" INTEGER NOT NULL,
    "guild_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "channel_id" TEXT NOT NULL,
    "author_id" TEXT NOT NULL,
    "message_url" TEXT NOT NULL,
    "message_content" TEXT,
    "attachment_urls" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "message_created_at" TIMESTAMPTZ(3) NOT NULL,
    "message_edited_content" TEXT,
    "message_edited_at" TIMESTAMPTZ(3),
    "reference_id" TEXT,
    "reference_channel_id" TEXT,
    "reference_author_id" TEXT,
    "reference_url" TEXT,
    "reference_content" TEXT,
    "reference_attachment_urls" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "reference_created_at" TIMESTAMPTZ(3),
    "reported_by" TEXT NOT NULL,
    "additional_reporters" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "report_reason" TEXT,
    "reported_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "auto_disregard_at" TIMESTAMPTZ(3),
    "auto_reason" "MessageReportAutoReason",
    "status" "MessageReportStatus" NOT NULL DEFAULT 'Pending',
    "review_message_id" TEXT,
    "review_channel_id" TEXT,
    "message_deleted" BOOLEAN NOT NULL DEFAULT false,
    "message_deleted_by" TEXT,
    "message_deleted_source" "MessageDeletionSource",
    "reference_deleted" BOOLEAN NOT NULL DEFAULT false,
    "reference_deleted_by" TEXT,
    "reference_deleted_source" "MessageDeletionSource",
    "resolved_by" TEXT,
    "resolved_at" TIMESTAMPTZ(3),

    CONSTRAINT "MessageReport_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "CustomCommandSession" (
    "id" TEXT NOT NULL,
    "guild_id" TEXT NOT NULL,
    "command_name" TEXT NOT NULL,
    "definition_hash" TEXT NOT NULL,
    "kind" "CustomCommandSessionKind" NOT NULL,
    "step_path" TEXT NOT NULL,
    "values" JSONB NOT NULL,
    "executor_id" TEXT NOT NULL,
    "channel_id" TEXT NOT NULL,
    "message_id" TEXT,
    "allowed_user_id" TEXT,
    "pressed_by" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "due_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomCommandSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustomCommandValue" (
    "guild_id" TEXT NOT NULL,
    "scope_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomCommandValue_pkey" PRIMARY KEY ("guild_id","scope_id","key")
);

-- CreateTable
CREATE TABLE "CustomCommandRun" (
    "id" INTEGER NOT NULL,
    "guild_id" TEXT NOT NULL,
    "command_name" TEXT NOT NULL,
    "executor_id" TEXT NOT NULL,
    "executor_name" TEXT,
    "channel_id" TEXT NOT NULL,
    "status" "CustomCommandRunStatus" NOT NULL,
    "message" TEXT,
    "step_path" TEXT,
    "steps_run" INTEGER NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomCommandRun_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "DetectionSignal" (
    "guild_id" TEXT NOT NULL,
    "id" INTEGER NOT NULL,
    "source" "SignalSource" NOT NULL,
    "producer" TEXT NOT NULL,
    "plugin_app_id" TEXT,
    "kind" TEXT NOT NULL,
    "subject_type" "DetectionSubjectType" NOT NULL,
    "subject_id" TEXT NOT NULL,
    "member_id" TEXT,
    "channel_id" TEXT,
    "related" JSONB NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL,
    "fallback" BOOLEAN NOT NULL DEFAULT false,
    "evidence" JSONB NOT NULL,
    "content" JSONB,
    "content_removed_at" TIMESTAMPTZ(3),
    "observed_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "idempotency_key" TEXT,
    "plugin_kind_version" INTEGER,
    "used_by_flows" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "facts" JSONB,
    "routed_to" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "route_hops" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "size" INTEGER NOT NULL,
    "content_size" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "DetectionSignal_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "DetectionCase" (
    "guild_id" TEXT NOT NULL,
    "id" INTEGER NOT NULL,
    "flow_id" TEXT NOT NULL,
    "flow_name" TEXT NOT NULL,
    "subject_type" "DetectionSubjectType" NOT NULL,
    "subject_id" TEXT NOT NULL,
    "member_id" TEXT,
    "status" "DetectionCaseStatus" NOT NULL DEFAULT 'Open',
    "score" INTEGER NOT NULL,
    "peak_score" INTEGER NOT NULL,
    "band" INTEGER NOT NULL,
    "alerted_band" INTEGER NOT NULL,
    "level_score" INTEGER NOT NULL DEFAULT 0,
    "held_level" INTEGER,
    "waits_for_review" BOOLEAN NOT NULL DEFAULT false,
    "escalated_at" TIMESTAMPTZ(3),
    "opened_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "next_expiry_at" TIMESTAMPTZ(3),
    "closed_at" TIMESTAMPTZ(3),
    "closed_by_type" "DetectionActorType",
    "closed_by_id" TEXT,
    "close_reason" "DetectionCloseReason",
    "size" INTEGER NOT NULL,

    CONSTRAINT "DetectionCase_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "DetectionCaseSignal" (
    "guild_id" TEXT NOT NULL,
    "case_id" INTEGER NOT NULL,
    "signal_id" INTEGER NOT NULL,
    "flow_id" TEXT NOT NULL,
    "weight" INTEGER NOT NULL,
    "attached_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "DetectionCaseSignal_pkey" PRIMARY KEY ("guild_id","case_id","signal_id")
);

-- CreateTable
CREATE TABLE "DetectionCaseEvent" (
    "guild_id" TEXT NOT NULL,
    "id" INTEGER NOT NULL,
    "case_id" INTEGER NOT NULL,
    "type" "DetectionCaseEventType" NOT NULL,
    "actor_type" "DetectionActorType" NOT NULL,
    "actor_id" TEXT,
    "status" "DetectionCaseStatus" NOT NULL,
    "score" INTEGER NOT NULL,
    "band" INTEGER NOT NULL,
    "data" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "size" INTEGER NOT NULL,

    CONSTRAINT "DetectionCaseEvent_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "DetectionAction" (
    "guild_id" TEXT NOT NULL,
    "id" INTEGER NOT NULL,
    "case_id" INTEGER NOT NULL,
    "flow_id" TEXT NOT NULL,
    "level_score" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,
    "type" "DetectionActionType" NOT NULL,
    "params" JSONB NOT NULL,
    "status" "DetectionActionStatus" NOT NULL,
    "undo_status" "DetectionUndoStatus",
    "signal_ids" INTEGER[],
    "decided_by_type" "DetectionActorType" NOT NULL,
    "decided_by_id" TEXT,
    "infraction_id" INTEGER,
    "error_code" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "started_at" TIMESTAMPTZ(3),
    "completed_at" TIMESTAMPTZ(3),
    "undo_requested_by" TEXT,
    "undo_started_at" TIMESTAMPTZ(3),
    "undone_at" TIMESTAMPTZ(3),
    "size" INTEGER NOT NULL,

    CONSTRAINT "DetectionAction_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "DetectionGap" (
    "guild_id" TEXT NOT NULL,
    "id" INTEGER NOT NULL,
    "signal_id" INTEGER,
    "producer" TEXT NOT NULL,
    "subject_type" "DetectionSubjectType" NOT NULL,
    "subject_id" TEXT NOT NULL,
    "member_id" TEXT,
    "input" TEXT NOT NULL,
    "reason" "DetectionGapReason" NOT NULL,
    "observed_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "size" INTEGER NOT NULL,

    CONSTRAINT "DetectionGap_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "DetectionScanBudget" (
    "guild_id" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "scans" INTEGER NOT NULL,
    "account_scans" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "DetectionScanBudget_pkey" PRIMARY KEY ("guild_id","day")
);

-- CreateTable
CREATE TABLE "DetectionTokenBudget" (
    "guild_id" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "tokens" INTEGER NOT NULL DEFAULT 0,
    "scans" INTEGER NOT NULL DEFAULT 0,
    "notified" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "DetectionTokenBudget_pkey" PRIMARY KEY ("guild_id","month")
);

-- CreateTable
CREATE TABLE "DetectionAlert" (
    "guild_id" TEXT NOT NULL,
    "case_id" INTEGER NOT NULL,
    "channel_id" TEXT NOT NULL,
    "webhook_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "band" INTEGER NOT NULL,
    "is_escalated" BOOLEAN NOT NULL DEFAULT false,
    "shows_content" BOOLEAN NOT NULL DEFAULT false,
    "is_redacted" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "DetectionAlert_pkey" PRIMARY KEY ("guild_id","case_id")
);

-- CreateTable
CREATE TABLE "DetectionAlertPause" (
    "guild_id" TEXT NOT NULL,
    "problem" TEXT NOT NULL,
    "paused_at" TIMESTAMPTZ(3) NOT NULL,
    "is_noticed" BOOLEAN NOT NULL DEFAULT false,
    "missed_case_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],

    CONSTRAINT "DetectionAlertPause_pkey" PRIMARY KEY ("guild_id")
);

-- CreateTable
CREATE TABLE "AuditEntry" (
    "guild_id" TEXT NOT NULL,
    "id" INTEGER NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "kind" "AuditKind" NOT NULL,
    "action" TEXT NOT NULL,
    "actor_type" "AuditActorType" NOT NULL,
    "actor_id" TEXT,
    "actor_name" TEXT,
    "target_id" TEXT,
    "channel_id" TEXT,
    "reference_type" TEXT,
    "reference_id" INTEGER,
    "reason" TEXT,
    "count" INTEGER,
    "until" TIMESTAMPTZ(3),
    "note" TEXT,

    CONSTRAINT "AuditEntry_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "DetectionProfile" (
    "guild_id" TEXT NOT NULL,
    "member_id" TEXT NOT NULL,
    "key_id" TEXT NOT NULL,
    "hashes" JSONB NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "size" INTEGER NOT NULL,

    CONSTRAINT "DetectionProfile_pkey" PRIMARY KEY ("guild_id","member_id")
);

-- CreateTable
CREATE TABLE "DetectionProfileSweep" (
    "guild_id" TEXT NOT NULL,
    "key_id" TEXT NOT NULL,
    "taken" TEXT[],
    "reading" TEXT[],
    "cursor" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "DetectionProfileSweep_pkey" PRIMARY KEY ("guild_id")
);

-- CreateTable
CREATE TABLE "DetectionName" (
    "guild_id" TEXT NOT NULL,
    "id" INTEGER NOT NULL,
    "member_id" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "value_hash" TEXT NOT NULL,
    "first_seen_at" TIMESTAMPTZ(3) NOT NULL,
    "size" INTEGER NOT NULL,

    CONSTRAINT "DetectionName_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "DetectionWithheldValue" (
    "guild_id" TEXT NOT NULL,
    "value_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "DetectionWithheldValue_pkey" PRIMARY KEY ("guild_id","value_hash")
);

-- CreateTable
CREATE TABLE "DetectionSkip" (
    "guild_id" TEXT NOT NULL,
    "id" INTEGER NOT NULL,
    "member_id" TEXT NOT NULL,
    "channel_id" TEXT NOT NULL,
    "hour" TIMESTAMPTZ(3) NOT NULL,
    "reason" "DetectionGapReason" NOT NULL,
    "part" INTEGER NOT NULL,
    "message_ids" TEXT[],
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "size" INTEGER NOT NULL,

    CONSTRAINT "DetectionSkip_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "PluginKey" (
    "guild_id" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "secret_hash" TEXT NOT NULL,
    "kinds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "requests_per_minute" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "created_by" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "last_used_at" TIMESTAMPTZ(3),
    "last_ip" TEXT,

    CONSTRAINT "PluginKey_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "PluginKindVersion" (
    "guild_id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "declaration" JSONB NOT NULL,
    "declared_at" TIMESTAMPTZ(3) NOT NULL,
    "superseded_at" TIMESTAMPTZ(3),

    CONSTRAINT "PluginKindVersion_pkey" PRIMARY KEY ("guild_id","app_id","kind","version")
);

-- CreateTable
CREATE TABLE "PluginAppState" (
    "guild_id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "heard_at" TIMESTAMPTZ(3) NOT NULL,
    "signal_at" TIMESTAMPTZ(3),
    "day" TEXT NOT NULL,
    "accepted" INTEGER NOT NULL DEFAULT 0,
    "refused" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "PluginAppState_pkey" PRIMARY KEY ("guild_id","app_id")
);

-- CreateTable
CREATE TABLE "PluginWebhook" (
    "guild_id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "set_at" TIMESTAMPTZ(3) NOT NULL,
    "set_by" TEXT NOT NULL,
    "delivered_at" TIMESTAMPTZ(3),
    "failed_at" TIMESTAMPTZ(3),
    "failure" TEXT,
    "is_reported" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "PluginWebhook_pkey" PRIMARY KEY ("guild_id","app_id")
);

-- CreateTable
CREATE TABLE "PluginNotice" (
    "guild_id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "id" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "attempts" INTEGER NOT NULL,
    "next_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PluginNotice_pkey" PRIMARY KEY ("guild_id","app_id","id")
);

-- CreateTable
CREATE TABLE "DetectionFlowDay" (
    "guild_id" TEXT NOT NULL,
    "flow_id" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "flow_name" TEXT NOT NULL,
    "opened" INTEGER NOT NULL DEFAULT 0,
    "closed_by_itself" INTEGER NOT NULL DEFAULT 0,
    "confirmed" INTEGER NOT NULL DEFAULT 0,
    "false_positive" INTEGER NOT NULL DEFAULT 0,
    "expired" INTEGER NOT NULL DEFAULT 0,
    "moved" INTEGER NOT NULL DEFAULT 0,
    "reviewed_15m" INTEGER NOT NULL DEFAULT 0,
    "reviewed_1h" INTEGER NOT NULL DEFAULT 0,
    "reviewed_6h" INTEGER NOT NULL DEFAULT 0,
    "reviewed_1d" INTEGER NOT NULL DEFAULT 0,
    "reviewed_3d" INTEGER NOT NULL DEFAULT 0,
    "reviewed_later" INTEGER NOT NULL DEFAULT 0,
    "size" INTEGER NOT NULL,

    CONSTRAINT "DetectionFlowDay_pkey" PRIMARY KEY ("guild_id","flow_id","day")
);

-- CreateTable
CREATE TABLE "DetectionKindDay" (
    "guild_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "confirmed" INTEGER NOT NULL DEFAULT 0,
    "false_positive" INTEGER NOT NULL DEFAULT 0,
    "size" INTEGER NOT NULL,

    CONSTRAINT "DetectionKindDay_pkey" PRIMARY KEY ("guild_id","kind","day")
);

-- CreateTable
CREATE TABLE "DetectionSkipDay" (
    "guild_id" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "reason" "DetectionGapReason" NOT NULL,
    "messages" INTEGER NOT NULL,

    CONSTRAINT "DetectionSkipDay_pkey" PRIMARY KEY ("guild_id","day","reason")
);

-- CreateTable
CREATE TABLE "DetectionSkipTotal" (
    "guild_id" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,

    CONSTRAINT "DetectionSkipTotal_pkey" PRIMARY KEY ("guild_id")
);

-- CreateTable
CREATE TABLE "DetectionAccountLink" (
    "guild_id" TEXT NOT NULL,
    "id" INTEGER NOT NULL,
    "first_id" TEXT NOT NULL,
    "second_id" TEXT NOT NULL,
    "pattern_id" TEXT NOT NULL,
    "pattern_name" TEXT NOT NULL,
    "channel_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "size" INTEGER NOT NULL,

    CONSTRAINT "DetectionAccountLink_pkey" PRIMARY KEY ("guild_id","id")
);

-- CreateTable
CREATE TABLE "DetectionDeparture" (
    "guild_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "kind" "DetectionDepartureKind" NOT NULL,
    "names" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "avatar" TEXT,
    "avatar_print" TEXT,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "size" INTEGER NOT NULL,

    CONSTRAINT "DetectionDeparture_pkey" PRIMARY KEY ("guild_id","user_id","kind")
);

-- CreateTable
CREATE TABLE "ErasureRequest" (
    "id" SERIAL NOT NULL,
    "user_id" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "note" TEXT,
    "status" "ErasureStatus" NOT NULL DEFAULT 'Pending',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "due_at" TIMESTAMPTZ(3) NOT NULL,
    "resolved_at" TIMESTAMPTZ(3),
    "resolved_by" TEXT,
    "resolution" TEXT,

    CONSTRAINT "ErasureRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DevAuditEntry" (
    "id" SERIAL NOT NULL,
    "actor_id" TEXT,
    "actor_name" TEXT,
    "action" TEXT NOT NULL,
    "detail" TEXT NOT NULL,
    "ip" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DevAuditEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IdCounter" (
    "guild_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "value" INTEGER NOT NULL,

    CONSTRAINT "IdCounter_pkey" PRIMARY KEY ("guild_id","kind")
);

-- CreateIndex
CREATE INDEX "BotError_guild_id_last_seen_at_id_idx" ON "BotError"("guild_id", "last_seen_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "BotError_last_seen_at_idx" ON "BotError"("last_seen_at");

-- CreateIndex
CREATE INDEX "Transcript_expires_at_idx" ON "Transcript"("expires_at");

-- CreateIndex
CREATE INDEX "Transcript_guild_id_created_at_idx" ON "Transcript"("guild_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "TranscriptMedia_r2_key_key" ON "TranscriptMedia"("r2_key");

-- CreateIndex
CREATE INDEX "TranscriptMedia_guild_id_created_at_idx" ON "TranscriptMedia"("guild_id", "created_at");

-- CreateIndex
CREATE INDEX "TranscriptMediaReference_media_id_idx" ON "TranscriptMediaReference"("media_id");

-- CreateIndex
CREATE INDEX "TierGrant_guild_id_idx" ON "TierGrant"("guild_id");

-- CreateIndex
CREATE UNIQUE INDEX "TierKey_code_hash_key" ON "TierKey"("code_hash");

-- CreateIndex
CREATE INDEX "ChannelLock_guild_id_idx" ON "ChannelLock"("guild_id");

-- CreateIndex
CREATE INDEX "AdaptiveSlowmode_guild_id_idx" ON "AdaptiveSlowmode"("guild_id");

-- CreateIndex
CREATE INDEX "ChannelLockExpiration_expires_at_idx" ON "ChannelLockExpiration"("expires_at");

-- CreateIndex
CREATE INDEX "LockdownExpiration_expires_at_idx" ON "LockdownExpiration"("expires_at");

-- CreateIndex
CREATE INDEX "Highlight_guild_id_idx" ON "Highlight"("guild_id");

-- CreateIndex
CREATE INDEX "HighlightChannelScope_guild_id_idx" ON "HighlightChannelScope"("guild_id");

-- CreateIndex
CREATE UNIQUE INDEX "Infraction_audit_log_id_key" ON "Infraction"("audit_log_id");

-- CreateIndex
CREATE INDEX "Infraction_guild_id_target_id_action_created_at_idx" ON "Infraction"("guild_id", "target_id", "action", "created_at" DESC);

-- CreateIndex
CREATE INDEX "Infraction_guild_id_target_id_threshold_key_created_at_idx" ON "Infraction"("guild_id", "target_id", "threshold_key", "created_at" DESC);

-- CreateIndex
CREATE INDEX "InfractionEvidence_guild_id_infraction_id_created_at_idx" ON "InfractionEvidence"("guild_id", "infraction_id", "created_at");

-- CreateIndex
CREATE INDEX "InfractionEvidence_guild_id_created_at_idx" ON "InfractionEvidence"("guild_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "InfractionRemovalJob_guild_id_infraction_id_key" ON "InfractionRemovalJob"("guild_id", "infraction_id");

-- CreateIndex
CREATE INDEX "ModeratorNote_guild_id_target_id_created_at_idx" ON "ModeratorNote"("guild_id", "target_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "BanRequest_review_message_id_key" ON "BanRequest"("review_message_id");

-- CreateIndex
CREATE INDEX "BanRequest_guild_id_target_id_status_idx" ON "BanRequest"("guild_id", "target_id", "status");

-- CreateIndex
CREATE INDEX "BanRequest_guild_id_status_requested_at_idx" ON "BanRequest"("guild_id", "status", "requested_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "BanRequest_guild_id_infraction_id_key" ON "BanRequest"("guild_id", "infraction_id");

-- CreateIndex
CREATE UNIQUE INDEX "MessageReport_review_message_id_key" ON "MessageReport"("review_message_id");

-- CreateIndex
CREATE INDEX "MessageReport_guild_id_message_id_status_idx" ON "MessageReport"("guild_id", "message_id", "status");

-- CreateIndex
CREATE INDEX "MessageReport_guild_id_reference_id_status_idx" ON "MessageReport"("guild_id", "reference_id", "status");

-- CreateIndex
CREATE INDEX "MessageReport_guild_id_author_id_status_reported_at_idx" ON "MessageReport"("guild_id", "author_id", "status", "reported_at" DESC);

-- CreateIndex
CREATE INDEX "MessageReport_guild_id_status_reported_at_idx" ON "MessageReport"("guild_id", "status", "reported_at" DESC);

-- CreateIndex
CREATE INDEX "MessageReport_guild_id_reported_at_idx" ON "MessageReport"("guild_id", "reported_at");

-- CreateIndex
CREATE INDEX "MessageReport_status_auto_disregard_at_idx" ON "MessageReport"("status", "auto_disregard_at");

-- CreateIndex
CREATE INDEX "CustomCommandSession_kind_due_at_idx" ON "CustomCommandSession"("kind", "due_at");

-- CreateIndex
CREATE INDEX "CustomCommandSession_guild_id_idx" ON "CustomCommandSession"("guild_id");

-- CreateIndex
CREATE INDEX "CustomCommandRun_guild_id_created_at_id_idx" ON "CustomCommandRun"("guild_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "CustomCommandRun_created_at_idx" ON "CustomCommandRun"("created_at");

-- CreateIndex
CREATE INDEX "DetectionSignal_guild_id_subject_type_subject_id_expires_at_idx" ON "DetectionSignal"("guild_id", "subject_type", "subject_id", "expires_at");

-- CreateIndex
CREATE INDEX "DetectionSignal_guild_id_member_id_expires_at_idx" ON "DetectionSignal"("guild_id", "member_id", "expires_at");

-- CreateIndex
CREATE INDEX "DetectionSignal_guild_id_created_at_idx" ON "DetectionSignal"("guild_id", "created_at");

-- CreateIndex
CREATE INDEX "DetectionSignal_created_at_idx" ON "DetectionSignal"("created_at");

-- CreateIndex
CREATE INDEX "DetectionSignal_observed_at_idx" ON "DetectionSignal"("observed_at");

-- CreateIndex
CREATE UNIQUE INDEX "DetectionSignal_guild_id_producer_idempotency_key_key" ON "DetectionSignal"("guild_id", "producer", "idempotency_key");

-- CreateIndex
CREATE INDEX "DetectionCase_guild_id_status_opened_at_idx" ON "DetectionCase"("guild_id", "status", "opened_at");

-- CreateIndex
CREATE INDEX "DetectionCase_guild_id_flow_id_subject_type_subject_id_stat_idx" ON "DetectionCase"("guild_id", "flow_id", "subject_type", "subject_id", "status");

-- CreateIndex
CREATE INDEX "DetectionCase_guild_id_member_id_opened_at_idx" ON "DetectionCase"("guild_id", "member_id", "opened_at");

-- CreateIndex
CREATE INDEX "DetectionCase_guild_id_status_closed_at_idx" ON "DetectionCase"("guild_id", "status", "closed_at");

-- CreateIndex
CREATE INDEX "DetectionCase_status_next_expiry_at_idx" ON "DetectionCase"("status", "next_expiry_at");

-- CreateIndex
CREATE INDEX "DetectionCase_status_opened_at_idx" ON "DetectionCase"("status", "opened_at");

-- CreateIndex
CREATE INDEX "DetectionCaseSignal_guild_id_signal_id_idx" ON "DetectionCaseSignal"("guild_id", "signal_id");

-- CreateIndex
CREATE UNIQUE INDEX "DetectionCaseSignal_guild_id_flow_id_signal_id_key" ON "DetectionCaseSignal"("guild_id", "flow_id", "signal_id");

-- CreateIndex
CREATE INDEX "DetectionCaseEvent_guild_id_case_id_created_at_idx" ON "DetectionCaseEvent"("guild_id", "case_id", "created_at");

-- CreateIndex
CREATE INDEX "DetectionAction_guild_id_case_id_idx" ON "DetectionAction"("guild_id", "case_id");

-- CreateIndex
CREATE INDEX "DetectionAction_status_created_at_idx" ON "DetectionAction"("status", "created_at");

-- CreateIndex
CREATE INDEX "DetectionAction_undo_status_created_at_idx" ON "DetectionAction"("undo_status", "created_at");

-- CreateIndex
CREATE INDEX "DetectionGap_guild_id_subject_type_subject_id_observed_at_idx" ON "DetectionGap"("guild_id", "subject_type", "subject_id", "observed_at");

-- CreateIndex
CREATE INDEX "DetectionGap_guild_id_member_id_observed_at_idx" ON "DetectionGap"("guild_id", "member_id", "observed_at");

-- CreateIndex
CREATE INDEX "DetectionGap_guild_id_created_at_idx" ON "DetectionGap"("guild_id", "created_at");

-- CreateIndex
CREATE INDEX "DetectionGap_created_at_idx" ON "DetectionGap"("created_at");

-- CreateIndex
CREATE INDEX "DetectionScanBudget_day_idx" ON "DetectionScanBudget"("day");

-- CreateIndex
CREATE INDEX "DetectionTokenBudget_month_idx" ON "DetectionTokenBudget"("month");

-- CreateIndex
CREATE INDEX "AuditEntry_guild_id_at_idx" ON "AuditEntry"("guild_id", "at");

-- CreateIndex
CREATE INDEX "AuditEntry_guild_id_kind_at_idx" ON "AuditEntry"("guild_id", "kind", "at");

-- CreateIndex
CREATE INDEX "AuditEntry_guild_id_actor_type_at_idx" ON "AuditEntry"("guild_id", "actor_type", "at");

-- CreateIndex
CREATE INDEX "AuditEntry_guild_id_actor_id_at_idx" ON "AuditEntry"("guild_id", "actor_id", "at");

-- CreateIndex
CREATE INDEX "AuditEntry_guild_id_target_id_at_idx" ON "AuditEntry"("guild_id", "target_id", "at");

-- CreateIndex
CREATE INDEX "AuditEntry_at_idx" ON "AuditEntry"("at");

-- CreateIndex
CREATE INDEX "DetectionName_guild_id_member_id_surface_first_seen_at_idx" ON "DetectionName"("guild_id", "member_id", "surface", "first_seen_at");

-- CreateIndex
CREATE INDEX "DetectionName_guild_id_value_hash_idx" ON "DetectionName"("guild_id", "value_hash");

-- CreateIndex
CREATE INDEX "DetectionName_first_seen_at_idx" ON "DetectionName"("first_seen_at");

-- CreateIndex
CREATE INDEX "DetectionWithheldValue_guild_id_created_at_idx" ON "DetectionWithheldValue"("guild_id", "created_at");

-- CreateIndex
CREATE INDEX "DetectionSkip_guild_id_member_id_hour_idx" ON "DetectionSkip"("guild_id", "member_id", "hour");

-- CreateIndex
CREATE INDEX "DetectionSkip_guild_id_channel_id_hour_idx" ON "DetectionSkip"("guild_id", "channel_id", "hour");

-- CreateIndex
CREATE INDEX "DetectionSkip_guild_id_created_at_idx" ON "DetectionSkip"("guild_id", "created_at");

-- CreateIndex
CREATE INDEX "DetectionSkip_created_at_idx" ON "DetectionSkip"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "DetectionSkip_guild_id_member_id_channel_id_hour_reason_par_key" ON "DetectionSkip"("guild_id", "member_id", "channel_id", "hour", "reason", "part");

-- CreateIndex
CREATE INDEX "PluginKey_guild_id_app_id_idx" ON "PluginKey"("guild_id", "app_id");

-- CreateIndex
CREATE INDEX "PluginNotice_next_at_idx" ON "PluginNotice"("next_at");

-- CreateIndex
CREATE INDEX "PluginNotice_guild_id_created_at_idx" ON "PluginNotice"("guild_id", "created_at");

-- CreateIndex
CREATE INDEX "PluginNotice_created_at_idx" ON "PluginNotice"("created_at");

-- CreateIndex
CREATE INDEX "DetectionFlowDay_guild_id_day_idx" ON "DetectionFlowDay"("guild_id", "day");

-- CreateIndex
CREATE INDEX "DetectionFlowDay_day_idx" ON "DetectionFlowDay"("day");

-- CreateIndex
CREATE INDEX "DetectionKindDay_guild_id_day_idx" ON "DetectionKindDay"("guild_id", "day");

-- CreateIndex
CREATE INDEX "DetectionSkipDay_day_idx" ON "DetectionSkipDay"("day");

-- CreateIndex
CREATE INDEX "DetectionAccountLink_guild_id_second_id_idx" ON "DetectionAccountLink"("guild_id", "second_id");

-- CreateIndex
CREATE INDEX "DetectionAccountLink_guild_id_pattern_id_idx" ON "DetectionAccountLink"("guild_id", "pattern_id");

-- CreateIndex
CREATE UNIQUE INDEX "DetectionAccountLink_guild_id_first_id_second_id_key" ON "DetectionAccountLink"("guild_id", "first_id", "second_id");

-- CreateIndex
CREATE INDEX "DetectionDeparture_guild_id_kind_at_idx" ON "DetectionDeparture"("guild_id", "kind", "at");

-- CreateIndex
CREATE INDEX "DetectionDeparture_expires_at_idx" ON "DetectionDeparture"("expires_at");

-- CreateIndex
CREATE INDEX "ErasureRequest_status_due_at_idx" ON "ErasureRequest"("status", "due_at");

-- CreateIndex
CREATE INDEX "ErasureRequest_user_id_idx" ON "ErasureRequest"("user_id");

-- CreateIndex
CREATE INDEX "DevAuditEntry_created_at_idx" ON "DevAuditEntry"("created_at");

-- CreateIndex
CREATE INDEX "DevAuditEntry_actor_id_created_at_idx" ON "DevAuditEntry"("actor_id", "created_at");

-- AddForeignKey
ALTER TABLE "TranscriptMediaReference" ADD CONSTRAINT "TranscriptMediaReference_transcript_id_fkey" FOREIGN KEY ("transcript_id") REFERENCES "Transcript"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TranscriptMediaReference" ADD CONSTRAINT "TranscriptMediaReference_media_id_fkey" FOREIGN KEY ("media_id") REFERENCES "TranscriptMedia"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HighlightChannelScope" ADD CONSTRAINT "HighlightChannelScope_user_id_guild_id_fkey" FOREIGN KEY ("user_id", "guild_id") REFERENCES "Highlight"("user_id", "guild_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InfractionEvidence" ADD CONSTRAINT "InfractionEvidence_guild_id_infraction_id_fkey" FOREIGN KEY ("guild_id", "infraction_id") REFERENCES "Infraction"("guild_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DetectionCaseSignal" ADD CONSTRAINT "DetectionCaseSignal_guild_id_case_id_fkey" FOREIGN KEY ("guild_id", "case_id") REFERENCES "DetectionCase"("guild_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DetectionCaseSignal" ADD CONSTRAINT "DetectionCaseSignal_guild_id_signal_id_fkey" FOREIGN KEY ("guild_id", "signal_id") REFERENCES "DetectionSignal"("guild_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DetectionCaseEvent" ADD CONSTRAINT "DetectionCaseEvent_guild_id_case_id_fkey" FOREIGN KEY ("guild_id", "case_id") REFERENCES "DetectionCase"("guild_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DetectionAction" ADD CONSTRAINT "DetectionAction_guild_id_case_id_fkey" FOREIGN KEY ("guild_id", "case_id") REFERENCES "DetectionCase"("guild_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

