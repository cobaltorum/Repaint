//! What can go wrong in a server, and what its owner can do about each.

macro_rules! problems {
    ($($name:ident = $code:literal: $title:literal, $description:literal, $solution:literal;)*) => {
        /// A problem that whoever runs a server can do something about.
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub enum Problem { $($name,)* }

        impl Problem {
            /// What it's saved under. A number is Discord's own code for it.
            pub fn code(self) -> &'static str {
                match self { $(Self::$name => $code,)* }
            }

            pub fn from_code(code: &str) -> Option<Self> {
                match code { $($code => Some(Self::$name),)* _ => None }
            }

            pub fn title(self) -> &'static str {
                match self { $(Self::$name => $title,)* }
            }

            pub fn description(self) -> &'static str {
                match self { $(Self::$name => $description,)* }
            }

            pub fn solution(self) -> &'static str {
                match self { $(Self::$name => $solution,)* }
            }
        }
    };
}

problems! {
    TranscriptLimit = "transcript_limit": "Transcript could not be generated",
        "The captured messages exceeded the transcript size limit, or this worker was already generating its maximum number of transcripts. The message deletion or moderation action still completed.",
        "Use smaller batches for future purges involving very large messages, and avoid starting many exports at once. Do not repeat the moderation action just to recreate its log. A transcript cannot reconstruct messages that were never captured.";

    AutomodWorkLimit = "automod_work_limit": "Automod inspection reached its safety limit",
        "A trigger in this rule exceeded its matching work budget. Unconfirmed conditions were skipped; conclusively matched rules continued to run.",
        "Review complex regexes and overlapping word lists. Prefer Words with WholeWord for literal lists, and simplify large repetitions or split expressions into smaller rules. Unicode boundaries remain supported, but matching has a shared work budget.";

    AutomodCapacity = "automod_capacity": "Automod inspection was overloaded or expired",
        "This message could not be inspected before its deadline, or its guild reached the queue limit. This was not a clean no-match result.",
        "Review expensive rules and traffic bursts. If this affects multiple servers, the host may need more CPU capacity.";

    AutomodConfiguration = "automod_configuration": "Automod configuration could not be loaded",
        "The saved configuration was rejected by the automod engine. Inspection could not start for this configuration.",
        "Open automod settings and save the configuration again to see validation details. Reduce expanded regex repetitions and check the current program-size limits.";

    MissingPermissions = "50013": "Missing permissions",
        "Discord refused the action because Repaint does not have the required permissions or role hierarchy.",
        "Check Repaint's permissions in this server and channel. For moderation and role changes, place Repaint's highest role above the target's roles. Administrators and the server owner cannot be timed out.";

    MissingAccess = "50001": "Access denied",
        "Repaint can no longer access the requested Discord resource.",
        "Check channel access, permission overrides, and whether Repaint is still in the server.";

    UnknownWebhook = "10015": "Webhook no longer exists",
        "The configured webhook was deleted or is no longer available.",
        "Clear the feature's webhook setting and save, then select the destination channel again to create a replacement.";

    InvalidWebhookToken = "50027": "Webhook token is invalid",
        "Discord no longer accepts the configured webhook credentials.",
        "Clear the feature's webhook setting and save, then select the destination channel again to create a replacement.";

    UnknownChannel = "10003": "Channel no longer exists",
        "The channel configured for this action could not be found.",
        "Choose an existing channel in the feature's settings.";

    UnknownGuild = "10004": "Server unavailable",
        "Discord could not find the server for this action.",
        "Check that Repaint is still a member of this server and try again.";

    UnknownMember = "10007": "Member no longer in the server",
        "The target member left the server before the action could complete.",
        "Check that the member is still in the server before retrying the action.";

    UnknownMessage = "10008": "Message no longer exists",
        "The message was deleted before Repaint could update or remove it.",
        "No action is needed if the message was already removed. If this is a review message, submit a new report or request.";

    UnknownRole = "10011": "Role no longer exists",
        "A role used by this action could not be found.",
        "Remove the missing role from the feature's settings or select a replacement.";

    UnknownUser = "10013": "User unavailable",
        "Discord could not find the target user.",
        "Check the user ID and retry if the account is still available.";

    UnknownBan = "10026": "User is not banned",
        "The ban was removed before Repaint could undo it.",
        "No further action is needed if the user has already been unbanned.";

    CannotMessageUser = "50007": "Direct message could not be delivered",
        "Discord did not allow Repaint to send this user a direct message.",
        "The user may have disabled server DMs, blocked Repaint, or no longer share a server with it. The moderation action can still succeed without its notification.";

    ArchivedThread = "50083": "Thread is archived",
        "Repaint cannot send this message while the thread is archived.",
        "Unarchive the thread or select another destination channel.";

    StorageFull = "storage_full": "Storage is full",
        "One of this server's storage quotas is full, so Repaint has stopped storing new data there. When cached messages are full, deleted and edited message logs, message search, purges, quick actions, reports, and transcripts stop working for new messages.",
        "Turn on automatic cleanup for this store in General Settings, lower how long items are kept, or upgrade to Paintbrush for more storage.";

    DetectionStorageLow = "detection_storage_low": "AI Auto Moderation storage is nearly full",
        "New signals are being saved without their flagged messages to keep room, so cases show them as not checked. Flows keep working until storage is full.",
        "Keep cleanup on for AI Auto Moderation in Plan & Storage, review open cases so closed ones can be removed, or upgrade to Paintbrush for more storage.";

    DetectionAvatarCheck = "detection_avatar_check": "Some avatars aren't compared",
        "Avatars are compared with banned members', but one couldn't be, because the media service didn't answer or too many were waiting. Names are still compared.",
        "If this keeps happening outside a raid, ask whoever runs this Repaint instance to check its media service.";

    PluginKeyDead = "plugin_key_dead": "A plugin app is using a key that no longer works",
        "A key that was revoked, or expired after being rotated, is still being sent to the Plugin API. Its calls are refused.",
        "Give the app a current key from the Plugins page, or remove the old one from wherever it's set.";

    PluginWebhookFailing = "plugin_webhook_failing": "A plugin app isn't getting its notices",
        "Repaint couldn't deliver word of case changes to a plugin app's address. It tries again for about a day, then drops what it couldn't send.",
        "Check the address and that the app is running, on the Plugins page. The app can read the cases it missed through the Plugin API.";

    PluginRateLimited = "plugin_rate_limited": "A plugin app reached its request limit",
        "A plugin app sent more requests in a minute than its key or this server's plan allows, so some were refused. The app can send them again.",
        "Have the app send fewer, larger batches, raise the key's limit on the Plugins page, or upgrade to Paintbrush for more requests.";

    DetectionAccountFingerprints = "detection_account_fingerprints": "Account fingerprints are full",
        "This server reads members' profiles, but keeps as many fingerprints as its plan allows, so changes by members without one aren't noticed. New members are still read.",
        "Switch off profile surfaces you no longer need, or upgrade to Paintbrush.";

    DetectionAccountLinks = "detection_account_links": "Linked accounts couldn't be kept",
        "An alt pattern matched, but this server keeps as many linked accounts as its plan allows, or AI Auto Moderation storage is full, so the accounts weren't linked.",
        "Remove links you no longer need from case pages, remove a pattern's links, free AI Auto Moderation storage, or upgrade to Paintbrush.";

    DetectionRouteTarget = "detection_route_target": "A flow routes nowhere",
        "A flow tried to move a signal or case to a flow that's off or past your plan's flow limit, so it stayed where it was.",
        "Turn the target flow on, remove the Route step, or upgrade to Paintbrush for more flows.";

    DetectionAlertChannel = "detection_alert_channel": "AI Auto Moderation alerts are paused",
        "Repaint can't post case alerts in the alert channel right now, and media isn't scanned until it can, since only that channel may show it. Cases are still recorded, and alerts resume with a count of what was missed once the channel works again.",
        "Make sure the alert channel is age-restricted and that Repaint's webhook is still there, or choose the alert channel again in Auto Moderation > AI Auto Moderation.";

    DetectionAutomodRules = "detection_automod_rules": "Filter bypass can't read AutoMod rules",
        "Repaint couldn't read this server's Discord AutoMod rules, so messages weren't checked against their blocked terms.",
        "Give Repaint the Manage Server permission, or turn off AutoMod keyword rules under Filter bypass in Auto Moderation > AI Auto Moderation.";

    DetectionBlockedTerms = "detection_blocked_terms": "Some blocked terms aren't checked",
        "This server has more blocked terms than fit in one Filter bypass check, so some are left out.",
        "Use fewer or shorter terms in Filter bypass's dictionaries or AutoMod's keyword lists, or turn off AutoMod keyword rules under Filter bypass.";

    DetectionQueueFull = "detection_queue_full": "Case queue is full",
        "This server reached its open case limit, so a flow applied its rule for a full queue: it refused the new case, expired its oldest one, or acted on the new one without review.",
        "Review open cases, let flows act on more of them automatically, or upgrade to Paintbrush for more open cases. Signals are still recorded.";

    StorageCleanupRecent = "storage_cleanup_recent": "Cleanup removed recent messages",
        "A storage cleanup removed cached messages less than a day old to stay under this server's quota. Deleted and edited message logs, message search, purges, quick actions, reports, and transcripts can't use those messages anymore.",
        "Raise the cleanup rule\'s target, turn off \"Delete newer items if needed\", or upgrade to Paintbrush for more message storage.";

    InvalidConfiguration = "invalid_configuration": "Saved configuration is invalid",
        "The saved server settings did not pass validation. Repaint is using the default settings until they are corrected.",
        "Review and save this server's settings again. If the dashboard cannot load the configuration, ask the bot operator to check the stored guild configuration against the current schema.";

    InvalidResponse = "invalid_response": "Response could not be rendered",
        "The configured response did not produce a valid Discord message.",
        "Check this response's template, conditional blocks, and Discord message limits. An intentionally empty or disabled response does not create this error.";

    ResponseShortened = "response_shortened": "Response was shortened to send",
        "A value in this response was longer than Discord allows, so Repaint cut it short and added how many characters were left out.",
        "Add a length to that variable in the response, such as ${message_content|truncate:512}, to choose where it's cut.";

    ReviewResponseFormat = "review_response_format": "A response couldn't replace a card",
        "The message was sent as a Components V2 card, and this server's response for its next state is a classic message. Discord can't turn a card back into one, so Repaint sent the default instead.",
        "Make that response a Components V2 message in the response editor, or reset it to the default.";

    AuditLogUnreadable = "audit_log_unreadable": "Repaint can't read the audit log",
        "Repaint couldn't tell who deleted a reported message, because it doesn't have the View Audit Log permission. The report says an unknown source deleted it, and deletion rules for moderators and bots can't apply.",
        "Give Repaint the View Audit Log permission.";

    InvalidWebhook = "invalid_webhook": "Webhook is not configured correctly",
        "The saved webhook URL could not be read.",
        "Clear the feature's webhook setting and save, then select the destination channel again to create a replacement.";

    RoleConfiguration = "role_configuration": "Role action cannot be applied",
        "A configured role or target is outside Repaint's allowed role hierarchy, is managed by Discord, or is no longer available.",
        "Check Manage Roles, move Repaint's highest role above the target and configured roles, and remove managed or missing roles from the action.";

    ChannelConfiguration = "channel_configuration": "Channel belongs to another server",
        "The configured message destination does not belong to this server.",
        "Choose a channel from this server in the action's settings.";

    DiscordUnavailable = "discord_unavailable": "Discord is temporarily unavailable",
        "Discord could not complete the request because of a temporary service or connection failure.",
        "Try the action again later. If it keeps happening, check Discord's service status.";

    RateLimited = "rate_limited": "Discord rate limit reached",
        "Discord could not complete the request after rate-limit handling.",
        "Wait before retrying. Reduce repeated actions if this continues.";
}
