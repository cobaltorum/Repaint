//! The main database's tables and enums. Generated from its migrations; write it again with
//! `UPDATE_TABLES=1 cargo test -p repaint-database tables`.

use crate::enumeration::enumeration;

enumeration!(AuditActorType, "AuditActorType", AuditActorTypeType { Moderator, Flow, Automod, Threshold, JoinProtection, Repaint });

enumeration!(AuditKind, "AuditKind", AuditKindType { Punishment, Deletion, Review, Lock, Change });

enumeration!(BanRequestStatus, "BanRequestStatus", BanRequestStatusType { Pending, Accepted, Denied, Disregarded, Resolved });

enumeration!(CustomCommandRunStatus, "CustomCommandRunStatus", CustomCommandRunStatusType { Completed, Failed, CooledDown, Denied, InvalidArguments, Errored, Paused });

enumeration!(CustomCommandSessionKind, "CustomCommandSessionKind", CustomCommandSessionKindType { Prompt, Schedule });

enumeration!(DetectionActionStatus, "DetectionActionStatus", DetectionActionStatusType { Proposed, Pending, Running, Succeeded, Failed, Cancelled });

enumeration!(DetectionActionType, "DetectionActionType", DetectionActionTypeType { DeleteContent, Infraction, Escalate, Route, Notify, Log, AskJev });

enumeration!(DetectionActorType, "DetectionActorType", DetectionActorTypeType { Moderator, Flow, Plugin, System });

enumeration!(DetectionCaseEventType, "DetectionCaseEventType", DetectionCaseEventTypeType { Opened, SignalAttached, SignalsExpired, BandRaised, CoverageGap, ActionsDecided, ActionCompleted, ActionUndone, StatusChanged, ModeratorAction, Escalated, Moved, MoveRefused });

enumeration!(DetectionCaseStatus, "DetectionCaseStatus", DetectionCaseStatusType { Open, Confirmed, Dismissed, AutoResolved, Expired });

enumeration!(DetectionCloseReason, "DetectionCloseReason", DetectionCloseReasonType { Reviewed, FlowPolicy, OverflowClosed, OverflowExpired, AgeLimit, ClosedByStep, Routed });

enumeration!(DetectionDepartureKind, "DetectionDepartureKind", DetectionDepartureKindType { Banned, Unbanned, Kicked });

enumeration!(DetectionGapReason, "DetectionGapReason", DetectionGapReasonType { Timeout, Unavailable, MissingPermission, OverBudget, Unsupported, StorageFull, Failed, Conditional, NotEscalated, SampledOut });

enumeration!(DetectionSubjectType, "DetectionSubjectType", DetectionSubjectTypeType { Member, Message, Channel, Server });

enumeration!(DetectionUndoStatus, "DetectionUndoStatus", DetectionUndoStatusType { Pending, Running, Succeeded, Skipped, Failed });

enumeration!(ErasureStatus, "ErasureStatus", ErasureStatusType { Pending, Completed, Declined });

enumeration!(EvidenceKind, "EvidenceKind", EvidenceKindType { Link, Text, Media });

enumeration!(InfractionAction, "InfractionAction", InfractionActionType { Warn, Mute, Kick, Ban, Unmute, Unban });

enumeration!(InfractionFlag, "InfractionFlag", InfractionFlagType { Automatic, Native, Quick });

enumeration!(LimitOverrideSource, "LimitOverrideSource", LimitOverrideSourceType { Developer });

enumeration!(MessageDeletionSource, "MessageDeletionSource", MessageDeletionSourceType { Repaint, Reviewer, Moderator, Bot, Ban, Author, Unknown });

enumeration!(MessageReportAutoReason, "MessageReportAutoReason", MessageReportAutoReasonType { AuthorBanned, MessageDeleted, Expired });

enumeration!(MessageReportStatus, "MessageReportStatus", MessageReportStatusType { Pending, Resolved, Disregarded, AutoResolved, AutoDisregarded });

enumeration!(ModerationSource, "ModerationSource", ModerationSourceType { Moderator, Automatic, Native });

enumeration!(ReviewReminderKind, "ReviewReminderKind", ReviewReminderKindType { MessageReports, BanRequests });

enumeration!(SignalSource, "SignalSource", SignalSourceType { Content, Risk, Report, Plugin });

enumeration!(TierGrantSource, "TierGrantSource", TierGrantSourceType { Key, Manual });

enumeration!(UsageKind, "UsageKind", UsageKindType { Transcripts, Media, Detection });

diesel::table! {
    #[sql_name = "AdaptiveSlowmode"]
    adaptive_slowmode (channel_id) {
        channel_id -> Text,
        guild_id -> Text,
        original_seconds -> Integer,
        current_seconds -> Integer,
        raised_at -> Timestamptz,
        changed_at -> Timestamptz,
    }
}

diesel::table! {
    #[sql_name = "AgeConfirmation"]
    age_confirmation (user_id) {
        user_id -> Text,
        confirmed_at -> Timestamptz,
        method -> Text,
        wording_version -> Integer,
    }
}

diesel::table! {
    #[sql_name = "ApplicationCommandDeployment"]
    application_command_deployment (application_id) {
        application_id -> Text,
        command_hash -> Text,
        command_ids -> Jsonb,
        deployed_at -> Timestamptz,
        commands -> Jsonb,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{AuditActorTypeType, AuditKindType};

    #[sql_name = "AuditEntry"]
    audit_entry (guild_id, id) {
        guild_id -> Text,
        id -> Integer,
        at -> Timestamptz,
        kind -> AuditKindType,
        action -> Text,
        actor_type -> AuditActorTypeType,
        actor_id -> Nullable<Text>,
        actor_name -> Nullable<Text>,
        target_id -> Nullable<Text>,
        channel_id -> Nullable<Text>,
        reference_type -> Nullable<Text>,
        reference_id -> Nullable<Integer>,
        reason -> Nullable<Text>,
        count -> Nullable<Integer>,
        until -> Nullable<Timestamptz>,
        note -> Nullable<Text>,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{BanRequestStatusType};

    #[sql_name = "BanRequest"]
    ban_request (id, guild_id) {
        id -> Integer,
        guild_id -> Text,
        target_id -> Text,
        requested_by -> Text,
        requested_at -> Timestamptz,
        expires_at -> Nullable<Timestamptz>,
        reason -> Nullable<Text>,
        status -> BanRequestStatusType,
        review_message_id -> Nullable<Text>,
        review_reason -> Nullable<Text>,
        resolved_by -> Nullable<Text>,
        resolved_at -> Nullable<Timestamptz>,
        target_timed_out -> Bool,
        infraction_id -> Nullable<Integer>,
    }
}

diesel::table! {
    #[sql_name = "BotError"]
    bot_error (id) {
        id -> Text,
        guild_id -> Text,
        title -> Text,
        description -> Text,
        solution -> Text,
        operation -> Text,
        code -> Text,
        channel_id -> Nullable<Text>,
        target_id -> Nullable<Text>,
        response_key -> Nullable<Text>,
        rule_id -> Nullable<Text>,
        occurrences -> Integer,
        first_seen_at -> Timestamptz,
        last_seen_at -> Timestamptz,
    }
}

diesel::table! {
    #[sql_name = "ChannelLock"]
    channel_lock (channel_id, role_id) {
        channel_id -> Text,
        role_id -> Text,
        guild_id -> Text,
        denied -> BigInt,
        allowed -> BigInt,
        created -> Bool,
        locked_at -> Timestamptz,
    }
}

diesel::table! {
    #[sql_name = "ChannelLockExpiration"]
    channel_lock_expiration (channel_id) {
        channel_id -> Text,
        guild_id -> Text,
        expires_at -> Timestamptz,
    }
}

diesel::table! {
    #[sql_name = "Config"]
    config (id) {
        id -> Text,
        data -> Jsonb,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{CustomCommandRunStatusType};

    #[sql_name = "CustomCommandRun"]
    custom_command_run (id, guild_id) {
        id -> Integer,
        guild_id -> Text,
        command_name -> Text,
        executor_id -> Text,
        executor_name -> Nullable<Text>,
        channel_id -> Text,
        status -> CustomCommandRunStatusType,
        message -> Nullable<Text>,
        step_path -> Nullable<Text>,
        steps_run -> Integer,
        duration_ms -> Integer,
        created_at -> Timestamptz,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{CustomCommandSessionKindType};

    #[sql_name = "CustomCommandSession"]
    custom_command_session (id) {
        id -> Text,
        guild_id -> Text,
        command_name -> Text,
        definition_hash -> Text,
        kind -> CustomCommandSessionKindType,
        step_path -> Text,
        values -> Jsonb,
        executor_id -> Text,
        channel_id -> Text,
        message_id -> Nullable<Text>,
        allowed_user_id -> Nullable<Text>,
        pressed_by -> Nullable<Array<Text>>,
        due_at -> Timestamptz,
        created_at -> Timestamptz,
    }
}

diesel::table! {
    #[sql_name = "CustomCommandValue"]
    custom_command_value (guild_id, scope_id, key) {
        guild_id -> Text,
        scope_id -> Text,
        key -> Text,
        value -> Text,
        updated_at -> Timestamptz,
    }
}

diesel::table! {
    #[sql_name = "DetectionAccountLink"]
    detection_account_link (guild_id, id) {
        guild_id -> Text,
        id -> Integer,
        first_id -> Text,
        second_id -> Text,
        pattern_id -> Text,
        pattern_name -> Text,
        channel_id -> Text,
        message_id -> Text,
        created_at -> Timestamptz,
        size -> Integer,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{DetectionActionStatusType, DetectionActionTypeType, DetectionActorTypeType, DetectionUndoStatusType};

    #[sql_name = "DetectionAction"]
    detection_action (guild_id, id) {
        guild_id -> Text,
        id -> Integer,
        case_id -> Integer,
        flow_id -> Text,
        level_score -> Integer,
        position -> Integer,
        #[sql_name = "type"]
        type_ -> DetectionActionTypeType,
        params -> Jsonb,
        status -> DetectionActionStatusType,
        undo_status -> Nullable<DetectionUndoStatusType>,
        signal_ids -> Nullable<Array<Integer>>,
        decided_by_type -> DetectionActorTypeType,
        decided_by_id -> Nullable<Text>,
        infraction_id -> Nullable<Integer>,
        error_code -> Nullable<Text>,
        created_at -> Timestamptz,
        started_at -> Nullable<Timestamptz>,
        completed_at -> Nullable<Timestamptz>,
        undo_requested_by -> Nullable<Text>,
        undo_started_at -> Nullable<Timestamptz>,
        undone_at -> Nullable<Timestamptz>,
        size -> Integer,
    }
}

diesel::table! {
    #[sql_name = "DetectionAlert"]
    detection_alert (guild_id, case_id) {
        guild_id -> Text,
        case_id -> Integer,
        channel_id -> Text,
        webhook_id -> Text,
        message_id -> Text,
        band -> Integer,
        is_escalated -> Bool,
        shows_content -> Bool,
        is_redacted -> Bool,
        updated_at -> Timestamptz,
    }
}

diesel::table! {
    #[sql_name = "DetectionAlertPause"]
    detection_alert_pause (guild_id) {
        guild_id -> Text,
        problem -> Text,
        paused_at -> Timestamptz,
        is_noticed -> Bool,
        missed_case_ids -> Nullable<Array<Text>>,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{DetectionActorTypeType, DetectionCaseStatusType, DetectionCloseReasonType, DetectionSubjectTypeType};

    #[sql_name = "DetectionCase"]
    detection_case (guild_id, id) {
        guild_id -> Text,
        id -> Integer,
        flow_id -> Text,
        flow_name -> Text,
        subject_type -> DetectionSubjectTypeType,
        subject_id -> Text,
        member_id -> Nullable<Text>,
        status -> DetectionCaseStatusType,
        score -> Integer,
        peak_score -> Integer,
        band -> Integer,
        alerted_band -> Integer,
        level_score -> Integer,
        held_level -> Nullable<Integer>,
        waits_for_review -> Bool,
        escalated_at -> Nullable<Timestamptz>,
        opened_at -> Timestamptz,
        updated_at -> Timestamptz,
        next_expiry_at -> Nullable<Timestamptz>,
        closed_at -> Nullable<Timestamptz>,
        closed_by_type -> Nullable<DetectionActorTypeType>,
        closed_by_id -> Nullable<Text>,
        close_reason -> Nullable<DetectionCloseReasonType>,
        size -> Integer,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{DetectionActorTypeType, DetectionCaseEventTypeType, DetectionCaseStatusType};

    #[sql_name = "DetectionCaseEvent"]
    detection_case_event (guild_id, id) {
        guild_id -> Text,
        id -> Integer,
        case_id -> Integer,
        #[sql_name = "type"]
        type_ -> DetectionCaseEventTypeType,
        actor_type -> DetectionActorTypeType,
        actor_id -> Nullable<Text>,
        status -> DetectionCaseStatusType,
        score -> Integer,
        band -> Integer,
        data -> Jsonb,
        created_at -> Timestamptz,
        size -> Integer,
    }
}

diesel::table! {
    #[sql_name = "DetectionCaseSignal"]
    detection_case_signal (guild_id, case_id, signal_id) {
        guild_id -> Text,
        case_id -> Integer,
        signal_id -> Integer,
        flow_id -> Text,
        weight -> Integer,
        attached_at -> Timestamptz,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{DetectionDepartureKindType};

    #[sql_name = "DetectionDeparture"]
    detection_departure (guild_id, user_id, kind) {
        guild_id -> Text,
        user_id -> Text,
        kind -> DetectionDepartureKindType,
        names -> Nullable<Array<Text>>,
        avatar -> Nullable<Text>,
        avatar_print -> Nullable<Text>,
        at -> Timestamptz,
        expires_at -> Timestamptz,
        size -> Integer,
    }
}

diesel::table! {
    #[sql_name = "DetectionFlowDay"]
    detection_flow_day (guild_id, flow_id, day) {
        guild_id -> Text,
        flow_id -> Text,
        day -> Text,
        flow_name -> Text,
        opened -> Integer,
        closed_by_itself -> Integer,
        confirmed -> Integer,
        false_positive -> Integer,
        expired -> Integer,
        moved -> Integer,
        reviewed_15m -> Integer,
        reviewed_1h -> Integer,
        reviewed_6h -> Integer,
        reviewed_1d -> Integer,
        reviewed_3d -> Integer,
        reviewed_later -> Integer,
        size -> Integer,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{DetectionGapReasonType, DetectionSubjectTypeType};

    #[sql_name = "DetectionGap"]
    detection_gap (guild_id, id) {
        guild_id -> Text,
        id -> Integer,
        signal_id -> Nullable<Integer>,
        producer -> Text,
        subject_type -> DetectionSubjectTypeType,
        subject_id -> Text,
        member_id -> Nullable<Text>,
        input -> Text,
        reason -> DetectionGapReasonType,
        observed_at -> Timestamptz,
        created_at -> Timestamptz,
        size -> Integer,
    }
}

diesel::table! {
    #[sql_name = "DetectionKindDay"]
    detection_kind_day (guild_id, kind, day) {
        guild_id -> Text,
        kind -> Text,
        day -> Text,
        confirmed -> Integer,
        false_positive -> Integer,
        size -> Integer,
    }
}

diesel::table! {
    #[sql_name = "DetectionName"]
    detection_name (guild_id, id) {
        guild_id -> Text,
        id -> Integer,
        member_id -> Text,
        surface -> Text,
        value -> Text,
        value_hash -> Text,
        first_seen_at -> Timestamptz,
        size -> Integer,
    }
}

diesel::table! {
    #[sql_name = "DetectionProfile"]
    detection_profile (guild_id, member_id) {
        guild_id -> Text,
        member_id -> Text,
        key_id -> Text,
        hashes -> Jsonb,
        updated_at -> Timestamptz,
        size -> Integer,
    }
}

diesel::table! {
    #[sql_name = "DetectionProfileSweep"]
    detection_profile_sweep (guild_id) {
        guild_id -> Text,
        key_id -> Text,
        taken -> Nullable<Array<Text>>,
        reading -> Nullable<Array<Text>>,
        cursor -> Text,
        started_at -> Timestamptz,
        finished_at -> Nullable<Timestamptz>,
    }
}

diesel::table! {
    #[sql_name = "DetectionScanBudget"]
    detection_scan_budget (guild_id, day) {
        guild_id -> Text,
        day -> Text,
        scans -> Integer,
        account_scans -> Integer,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{DetectionSubjectTypeType, SignalSourceType};

    #[sql_name = "DetectionSignal"]
    detection_signal (guild_id, id) {
        guild_id -> Text,
        id -> Integer,
        source -> SignalSourceType,
        producer -> Text,
        plugin_app_id -> Nullable<Text>,
        kind -> Text,
        subject_type -> DetectionSubjectTypeType,
        subject_id -> Text,
        member_id -> Nullable<Text>,
        channel_id -> Nullable<Text>,
        related -> Jsonb,
        confidence -> Double,
        fallback -> Bool,
        evidence -> Jsonb,
        content -> Nullable<Jsonb>,
        content_removed_at -> Nullable<Timestamptz>,
        observed_at -> Timestamptz,
        expires_at -> Timestamptz,
        idempotency_key -> Nullable<Text>,
        plugin_kind_version -> Nullable<Integer>,
        used_by_flows -> Nullable<Array<Text>>,
        facts -> Nullable<Jsonb>,
        routed_to -> Nullable<Array<Text>>,
        route_hops -> Integer,
        created_at -> Timestamptz,
        size -> Integer,
        content_size -> Integer,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{DetectionGapReasonType};

    #[sql_name = "DetectionSkip"]
    detection_skip (guild_id, id) {
        guild_id -> Text,
        id -> Integer,
        member_id -> Text,
        channel_id -> Text,
        hour -> Timestamptz,
        reason -> DetectionGapReasonType,
        part -> Integer,
        message_ids -> Nullable<Array<Text>>,
        created_at -> Timestamptz,
        size -> Integer,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{DetectionGapReasonType};

    #[sql_name = "DetectionSkipDay"]
    detection_skip_day (guild_id, day, reason) {
        guild_id -> Text,
        day -> Text,
        reason -> DetectionGapReasonType,
        messages -> Integer,
    }
}

diesel::table! {
    #[sql_name = "DetectionSkipTotal"]
    detection_skip_total (guild_id) {
        guild_id -> Text,
        bytes -> Integer,
    }
}

diesel::table! {
    #[sql_name = "DetectionTokenBudget"]
    detection_token_budget (guild_id, month) {
        guild_id -> Text,
        month -> Text,
        tokens -> Integer,
        scans -> Integer,
        notified -> Integer,
    }
}

diesel::table! {
    #[sql_name = "DetectionWithheldValue"]
    detection_withheld_value (guild_id, value_hash) {
        guild_id -> Text,
        value_hash -> Text,
        created_at -> Timestamptz,
    }
}

diesel::table! {
    #[sql_name = "DevAuditEntry"]
    dev_audit_entry (id) {
        id -> Integer,
        actor_id -> Nullable<Text>,
        actor_name -> Nullable<Text>,
        action -> Text,
        detail -> Text,
        ip -> Nullable<Text>,
        created_at -> Timestamptz,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{ErasureStatusType};

    #[sql_name = "ErasureRequest"]
    erasure_request (id) {
        id -> Integer,
        user_id -> Text,
        username -> Text,
        note -> Nullable<Text>,
        status -> ErasureStatusType,
        created_at -> Timestamptz,
        due_at -> Timestamptz,
        resolved_at -> Nullable<Timestamptz>,
        resolved_by -> Nullable<Text>,
        resolution -> Nullable<Text>,
    }
}

diesel::table! {
    #[sql_name = "EvidenceMessage"]
    evidence_message (guild_id, message_id) {
        guild_id -> Text,
        message_id -> Text,
        channel_id -> Text,
        webhook_id -> Text,
        infraction_id -> Integer,
        attachment_ids -> Nullable<Array<Text>>,
        erase -> Bool,
        attempts -> Integer,
        retry_at -> Timestamptz,
        created_at -> Timestamptz,
    }
}

diesel::table! {
    #[sql_name = "GuildApplicationCommandDeployment"]
    guild_application_command_deployment (application_id, guild_id) {
        application_id -> Text,
        guild_id -> Text,
        command_hash -> Text,
        command_ids -> Jsonb,
        deployed_at -> Timestamptz,
        commands -> Jsonb,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{UsageKindType};

    #[sql_name = "GuildStorageUsage"]
    guild_storage_usage (guild_id, kind) {
        guild_id -> Text,
        kind -> UsageKindType,
        bytes -> BigInt,
    }
}

diesel::table! {
    #[sql_name = "Highlight"]
    highlight (user_id, guild_id) {
        user_id -> Text,
        guild_id -> Text,
        patterns -> Nullable<Array<Text>>,
        user_blacklist -> Nullable<Array<Text>>,
    }
}

diesel::table! {
    #[sql_name = "HighlightChannelScope"]
    highlight_channel_scope (user_id, guild_id, channel_id) {
        user_id -> Text,
        guild_id -> Text,
        channel_id -> Text,
        #[sql_name = "type"]
        type_ -> Integer,
    }
}

diesel::table! {
    #[sql_name = "IdCounter"]
    id_counter (guild_id, kind) {
        guild_id -> Text,
        kind -> Text,
        value -> Integer,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{InfractionActionType, InfractionFlagType};

    #[sql_name = "Infraction"]
    infraction (id, guild_id) {
        id -> Integer,
        audit_log_id -> Nullable<Text>,
        guild_id -> Text,
        target_id -> Text,
        executor_id -> Text,
        created_at -> Timestamptz,
        expires_at -> Nullable<Timestamptz>,
        action -> InfractionActionType,
        flag -> Nullable<InfractionFlagType>,
        reason -> Nullable<Text>,
        threshold_key -> Nullable<Text>,
        threshold_basis -> Nullable<Jsonb>,
        log_message_url -> Nullable<Text>,
        log_copy_urls -> Nullable<Array<Text>>,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{EvidenceKindType};

    #[sql_name = "InfractionEvidence"]
    infraction_evidence (id, guild_id) {
        id -> Integer,
        guild_id -> Text,
        infraction_id -> Integer,
        author_id -> Text,
        kind -> EvidenceKindType,
        content -> Text,
        created_at -> Timestamptz,
        attachment_ids -> Nullable<Array<Text>>,
        message_id -> Nullable<Text>,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{InfractionActionType};

    #[sql_name = "InfractionRemovalJob"]
    infraction_removal_job (id, guild_id) {
        id -> Integer,
        guild_id -> Text,
        target_id -> Text,
        expires_at -> Timestamptz,
        infraction_id -> Integer,
        infraction_action -> InfractionActionType,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{LimitOverrideSourceType};

    #[sql_name = "LimitOverride"]
    limit_override (id) {
        id -> Integer,
        guild_id -> Text,
        key -> Text,
        value -> Double,
        source -> LimitOverrideSourceType,
        created_by -> Text,
        note -> Nullable<Text>,
        created_at -> Timestamptz,
        expires_at -> Nullable<Timestamptz>,
        revoked_at -> Nullable<Timestamptz>,
    }
}

diesel::table! {
    #[sql_name = "LockdownExpiration"]
    lockdown_expiration (guild_id) {
        guild_id -> Text,
        starting_channel_id -> Text,
        expires_at -> Timestamptz,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{MessageDeletionSourceType, MessageReportAutoReasonType, MessageReportStatusType};

    #[sql_name = "MessageReport"]
    message_report (id, guild_id) {
        id -> Integer,
        guild_id -> Text,
        message_id -> Text,
        channel_id -> Text,
        author_id -> Text,
        message_url -> Text,
        message_content -> Nullable<Text>,
        attachment_urls -> Nullable<Array<Text>>,
        message_created_at -> Timestamptz,
        message_edited_content -> Nullable<Text>,
        message_edited_at -> Nullable<Timestamptz>,
        reference_id -> Nullable<Text>,
        reference_channel_id -> Nullable<Text>,
        reference_author_id -> Nullable<Text>,
        reference_url -> Nullable<Text>,
        reference_content -> Nullable<Text>,
        reference_attachment_urls -> Nullable<Array<Text>>,
        reference_created_at -> Nullable<Timestamptz>,
        reported_by -> Text,
        additional_reporters -> Nullable<Array<Text>>,
        report_reason -> Nullable<Text>,
        reported_at -> Timestamptz,
        auto_disregard_at -> Nullable<Timestamptz>,
        auto_reason -> Nullable<MessageReportAutoReasonType>,
        status -> MessageReportStatusType,
        review_message_id -> Nullable<Text>,
        review_channel_id -> Nullable<Text>,
        message_deleted -> Bool,
        message_deleted_by -> Nullable<Text>,
        message_deleted_source -> Nullable<MessageDeletionSourceType>,
        reference_deleted -> Bool,
        reference_deleted_by -> Nullable<Text>,
        reference_deleted_source -> Nullable<MessageDeletionSourceType>,
        resolved_by -> Nullable<Text>,
        resolved_at -> Nullable<Timestamptz>,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{ModerationSourceType};

    #[sql_name = "ModerationDay"]
    moderation_day (guild_id, day, moderator_id, action, source) {
        guild_id -> Text,
        day -> Text,
        moderator_id -> Text,
        action -> Text,
        source -> ModerationSourceType,
        count -> Integer,
    }
}

diesel::table! {
    #[sql_name = "ModeratorNote"]
    moderator_note (id, guild_id) {
        id -> Integer,
        guild_id -> Text,
        target_id -> Text,
        author_id -> Text,
        content -> Text,
        created_at -> Timestamptz,
        updated_at -> Nullable<Timestamptz>,
    }
}

diesel::table! {
    #[sql_name = "PluginAppState"]
    plugin_app_state (guild_id, app_id) {
        guild_id -> Text,
        app_id -> Text,
        heard_at -> Timestamptz,
        signal_at -> Nullable<Timestamptz>,
        day -> Text,
        accepted -> Integer,
        refused -> Integer,
    }
}

diesel::table! {
    #[sql_name = "PluginKey"]
    plugin_key (guild_id, id) {
        guild_id -> Text,
        id -> Text,
        app_id -> Text,
        name -> Text,
        secret_hash -> Text,
        kinds -> Nullable<Array<Text>>,
        requests_per_minute -> Nullable<Integer>,
        created_at -> Timestamptz,
        created_by -> Text,
        expires_at -> Nullable<Timestamptz>,
        revoked_at -> Nullable<Timestamptz>,
        last_used_at -> Nullable<Timestamptz>,
        last_ip -> Nullable<Text>,
    }
}

diesel::table! {
    #[sql_name = "PluginKindVersion"]
    plugin_kind_version (guild_id, app_id, kind, version) {
        guild_id -> Text,
        app_id -> Text,
        kind -> Text,
        version -> Integer,
        declaration -> Jsonb,
        declared_at -> Timestamptz,
        superseded_at -> Nullable<Timestamptz>,
    }
}

diesel::table! {
    #[sql_name = "PluginNotice"]
    plugin_notice (guild_id, app_id, id) {
        guild_id -> Text,
        app_id -> Text,
        id -> Integer,
        payload -> Jsonb,
        attempts -> Integer,
        next_at -> Timestamptz,
        created_at -> Timestamptz,
    }
}

diesel::table! {
    #[sql_name = "PluginWebhook"]
    plugin_webhook (guild_id, app_id) {
        guild_id -> Text,
        app_id -> Text,
        url -> Text,
        secret -> Text,
        set_at -> Timestamptz,
        set_by -> Text,
        delivered_at -> Nullable<Timestamptz>,
        failed_at -> Nullable<Timestamptz>,
        failure -> Nullable<Text>,
        is_reported -> Bool,
    }
}

diesel::table! {
    #[sql_name = "QuickMute"]
    quick_mute (user_id, guild_id, reaction) {
        user_id -> Text,
        guild_id -> Text,
        reaction -> Text,
        duration_ms -> BigInt,
        reason -> Text,
        purge_amount -> Integer,
    }
}

diesel::table! {
    #[sql_name = "QuickPurge"]
    quick_purge (user_id, guild_id, reaction) {
        user_id -> Text,
        guild_id -> Text,
        reaction -> Text,
        purge_amount -> Integer,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{ReviewReminderKindType};

    #[sql_name = "ReviewReminder"]
    review_reminder (guild_id, kind) {
        guild_id -> Text,
        kind -> ReviewReminderKindType,
        sent_at -> Timestamptz,
    }
}

diesel::table! {
    #[sql_name = "ThresholdRun"]
    threshold_run (id) {
        id -> Integer,
        guild_id -> Text,
        target_id -> Text,
        threshold_id -> Text,
        created_at -> Timestamptz,
    }
}

diesel::table! {
    use diesel::sql_types::*;
    use super::{TierGrantSourceType};

    #[sql_name = "TierGrant"]
    tier_grant (id, guild_id) {
        id -> Integer,
        guild_id -> Text,
        tier -> Integer,
        source -> TierGrantSourceType,
        key_id -> Nullable<Integer>,
        granted_by -> Text,
        note -> Nullable<Text>,
        created_at -> Timestamptz,
        expires_at -> Nullable<Timestamptz>,
        revoked_at -> Nullable<Timestamptz>,
    }
}

diesel::table! {
    #[sql_name = "TierKey"]
    tier_key (id) {
        id -> Integer,
        code_hash -> Text,
        tier -> Integer,
        grant_duration_ms -> Nullable<BigInt>,
        max_redemptions -> Integer,
        redemption_count -> Integer,
        created_by -> Text,
        note -> Nullable<Text>,
        created_at -> Timestamptz,
        redeemable_until -> Nullable<Timestamptz>,
        revoked_at -> Nullable<Timestamptz>,
    }
}

diesel::table! {
    #[sql_name = "Transcript"]
    transcript (id) {
        id -> Text,
        guild_id -> Text,
        payload -> Bytea,
        created_at -> Timestamptz,
        expires_at -> Nullable<Timestamptz>,
        size -> Integer,
    }
}

diesel::table! {
    #[sql_name = "TranscriptMedia"]
    transcript_media (id) {
        id -> Text,
        guild_id -> Text,
        r2_key -> Text,
        size -> BigInt,
        content_type -> Nullable<Text>,
        original_size -> Nullable<BigInt>,
        kept_seconds -> Nullable<Double>,
        duration_seconds -> Nullable<Double>,
        created_at -> Timestamptz,
    }
}

diesel::table! {
    #[sql_name = "TranscriptMediaReference"]
    transcript_media_reference (transcript_id, media_id) {
        transcript_id -> Text,
        media_id -> Text,
    }
}

diesel::table! {
    #[sql_name = "UserConfig"]
    user_config (id) {
        id -> Text,
        data -> Jsonb,
    }
}

diesel::allow_tables_to_appear_in_same_query!(detection_action, detection_case);
diesel::allow_tables_to_appear_in_same_query!(detection_case_event, detection_case);
diesel::allow_tables_to_appear_in_same_query!(detection_case_signal, detection_case);
diesel::allow_tables_to_appear_in_same_query!(detection_case_signal, detection_signal);
diesel::allow_tables_to_appear_in_same_query!(highlight_channel_scope, highlight);
diesel::allow_tables_to_appear_in_same_query!(infraction_evidence, infraction);
diesel::allow_tables_to_appear_in_same_query!(transcript_media_reference, transcript);
diesel::allow_tables_to_appear_in_same_query!(transcript_media_reference, transcript_media);
