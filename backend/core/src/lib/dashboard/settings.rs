//! A server's settings on the dashboard: reading and saving them, the webhooks they post through,
//! its plan, and its plugin apps.

use std::{cmp::Reverse, collections::HashSet, sync::Arc, time::Duration};

use diesel::{
    BoolExpressionMethods, ExpressionMethods, NullableExpressionMethods, OptionalExtension,
    QueryDsl,
};
use diesel_async::{AsyncConnection, RunQueryDsl};
use jiff::{SignedDuration, Timestamp};
use repaint_config::{
    Guild, Need, NeededPermission, Settings as _,
    detection::{Detection, find_alt_pattern_problem},
    guild::{Plugins, Webhook as SavedWebhook},
    moderation::Acceptance,
    revision,
    tiers::{Limit, Tier},
};
use repaint_database::{
    CountedTable, next_id,
    tables::{
        BanRequestStatus, MessageReportStatus, TierGrantSource, UsageKind, ban_request,
        detection_account_link, detection_profile, message_report, tier_grant, tier_key,
    },
};
use repaint_service::info;
use repaint_text::length;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use twilight_model::guild::Permissions;

use super::{Answered, Context, Refusal, SETTINGS, ensure, read, rejected};
use crate::lib::{
    audit_log::{Action, Actor, Event},
    cache::Member,
    detection::ChannelProblem,
    discord::Webhook,
    handling::{Failure, Place},
    media::queries::usage,
    plans::known_tier,
    plugins::{Issued, KeyScope, WebhookChange, hex, new_signing_secret, read_address},
    settings::GUILD_CHANGED,
    utils::{Busy, ChannelId, GuildId, Remembered},
    variables::iso,
};

const NOT_RESTRICTED: &str = "AI Auto Moderation alerts need an age-restricted channel. Turn on \
    Age-Restricted Channel in the channel's settings, then save again.";

/// The version of the warning about saving files as evidence that counts.
const MEDIA_WARNING: i64 = 1;

/// The most webhooks Discord allows in a channel.
const MAX_WEBHOOKS: usize = 15;

/// Channels whose webhook is being set up.
pub type Webhooks = Busy<ChannelId>;

/// Servers' own AutoMod rules, so opening pages doesn't keep asking Discord.
pub type NativeRules = Remembered<GuildId, Value>;

pub fn native_rules() -> NativeRules {
    Remembered::new(1_000, Duration::from_secs(15))
}

pub(super) fn milliseconds(time: Option<Timestamp>) -> Option<i64> {
    time.map(Timestamp::as_millisecond)
}

fn write(settings: &Guild) -> Result<Value, Failure> {
    serde_json::to_value(settings)
        .map_err(|error| Failure::Other(format!("settings can't be written: {error}")))
}

// Reading and saving.

fn permission(needed: NeededPermission) -> (Permissions, &'static str) {
    match needed {
        NeededPermission::BanMembers => (Permissions::BAN_MEMBERS, "Ban Members"),
        NeededPermission::KickMembers => (Permissions::KICK_MEMBERS, "Kick Members"),
        NeededPermission::TimeoutMembers => (Permissions::MODERATE_MEMBERS, "Timeout Members"),
        NeededPermission::ManageMessages => (Permissions::MANAGE_MESSAGES, "Manage Messages"),
        NeededPermission::ManageNicknames => (Permissions::MANAGE_NICKNAMES, "Manage Nicknames"),
        NeededPermission::ViewAuditLog => (Permissions::VIEW_AUDIT_LOG, "View Audit Log"),
    }
}

/// Records who accepted the warning about saving files as evidence, whatever was sent.
fn record_acceptance(next: &mut Guild, saved: &Guild, actor: &str) -> Result<(), Refusal> {
    let evidence = &mut next.infractions.media_evidence;
    let accepts = |acceptance: &Option<Acceptance>| {
        acceptance
            .as_ref()
            .is_some_and(|found| found.version == MEDIA_WARNING)
    };
    let sent = evidence.acceptance.take();
    evidence.acceptance = saved.infractions.media_evidence.acceptance.clone();
    if !evidence.enabled || accepts(&evidence.acceptance) {
        return Ok(());
    }
    if !accepts(&sent) {
        return rejected(
            "Accept the warning for saving files as evidence, under Moderation > Punishments, \
             then save again.",
        );
    }

    evidence.acceptance = Some(Acceptance {
        version: MEDIA_WARNING,
        user_id: actor.to_owned(),
        accepted_at: Timestamp::now().as_millisecond(),
    });

    Ok(())
}

/// Finds what's wrong with a server's plugin apps, which also depends on the apps that whoever
/// runs Repaint registered.
fn plugin_problem(saved: &Detection, next: &Detection, registered: &[String]) -> Option<String> {
    let apps = &next.plugins.apps;

    // One that was connected before it was taken away doesn't hold up other changes.
    let unknown = apps.iter().find(|app| {
        let is_connected = saved.plugins.apps.iter().any(|own| own.id == app.id);
        !app.id.starts_with("own.") && !registered.contains(&app.id) && !is_connected
    });
    if let Some(app) = unknown {
        let id = &app.id;
        return Some(format!(
            "\"{id}\" isn't an app this Repaint instance has registered."
        ));
    }

    let belongs = |kind: &str| {
        let app = kind.rsplit_once('.').map(|(app, _)| app);
        app.is_some_and(|app| apps.iter().any(|own| own.id == app))
    };
    let stray = next
        .signals
        .keys()
        .find(|kind| !saved.signals.contains_key(*kind) && belongs(kind))?;

    Some(format!(
        "Set how \"{stray}\" counts where its app is connected, under Plugins."
    ))
}

/// Lists what changed about a server's plugin apps, for the audit log.
fn plugin_changes(saved: &Plugins, next: &Plugins) -> Vec<(Action, String)> {
    let apps = |plugins: &Plugins| -> Vec<String> {
        plugins.apps.iter().map(|app| app.id.clone()).collect()
    };
    let kinds = |plugins: &Plugins| -> Vec<String> {
        let kinds = plugins.apps.iter().flat_map(|app| &app.kinds);
        kinds.map(|kind| kind.kind.clone()).collect()
    };
    let added = |before: &[String], after: Vec<String>| {
        let mut added = after;
        added.retain(|one| !before.contains(one));
        added
    };
    let listed = [
        (Action::PluginAppConnected, added(&apps(saved), apps(next))),
        (
            Action::PluginAppDisconnected,
            added(&apps(next), apps(saved)),
        ),
        (Action::PluginKindOn, added(&kinds(saved), kinds(next))),
        (Action::PluginKindOff, added(&kinds(next), kinds(saved))),
    ];

    let listed = listed.into_iter();

    listed
        .flat_map(|(action, names)| names.into_iter().map(move |name| (action, name)))
        .collect()
}

impl Context {
    /// Gets the user as Discord describes them now.
    async fn editor(&self) -> Result<Arc<Member>, Refusal> {
        let editor = self.app.discord.fresh_member(self.guild.id, self.actor);
        match editor.await? {
            Some(editor) => Ok(editor),
            None => rejected("You need to be in this server to change that."),
        }
    }

    /// Checks that someone could do by hand what their new settings make Repaint do.
    async fn check_editor(&self, saved: &Guild, next: &Guild) -> Result<(), Refusal> {
        // Only those who may change the switch could have turned it off, which is checked before.
        if !next.dashboard.require_editor_permissions || self.guild.owner_id == self.actor {
            return Ok(());
        }

        let requirements = next.new_requirements(saved);
        if requirements.is_empty() {
            return Ok(());
        }

        let editor = self.editor().await?;
        for requirement in &requirements {
            let Some(reason) = self.missing_ability(&editor, &requirement.need).await? else {
                continue;
            };

            let note = if requirements.len() > 1 {
                " Settings you haven't changed aren't checked again."
            } else {
                ""
            };
            let setting = &requirement.setting;

            return rejected(format!("You can't save {setting}, because {reason}.{note}"));
        }

        Ok(())
    }

    async fn missing_ability(
        &self,
        editor: &Member,
        need: &Need,
    ) -> Result<Option<String>, Failure> {
        let cache = &self.app.cache;
        let guild_id = self.guild.id;
        let own = cache.permissions(guild_id, editor);
        if let Need::Permission { permission: needed } = need {
            let (bit, name) = permission(*needed);
            let missing = || format!("you need the {name} permission");
            return Ok((!own.contains(bit)).then(missing));
        }
        if !own.contains(Permissions::MANAGE_ROLES) {
            return Ok(Some("you need the Manage Roles permission".to_owned()));
        }

        let rank = |member| {
            let role = cache.highest_role(guild_id, member)?;
            Some((role.position, Reverse(role.id)))
        };
        let Need::Role { role_id } = need else {
            // Replacing roles takes whatever roles Repaint can.
            let me = self.app.myself(guild_id).await?;
            let is_above = match (rank(editor), rank(&me)) {
                (Some(editor), Some(me)) => editor > me,
                _ => false,
            };
            let missing = "it replaces roles, so your highest role has to be above Repaint's";
            return Ok((!is_above).then(|| missing.to_owned()));
        };

        // Nobody can be given @everyone, and a role that's gone can't be given at all.
        let role = role_id.parse().ok().filter(|id| *id != guild_id.cast());
        let Some(role) = role.and_then(|id| cache.role(guild_id, id)) else {
            return Ok(None);
        };

        let name = &role.name;
        if role.managed {
            return Ok(Some(format!("an integration manages the {name} role")));
        }

        let is_below = rank(editor).is_some_and(|rank| rank > (role.position, Reverse(role.id)));

        Ok((!is_below).then(|| format!("the {name} role isn't below your highest role")))
    }

    pub(super) async fn config(&self) -> Answered {
        let app = &self.app;
        let id = self.guild.id;
        let config = write(&self.settings.data)?;
        let mut body = json!({
            "revision": revision(&config),
            "config": config,
            "plan": self.plan().await?,
            "hasOpenAI": app.detecting.scans.has_openai(),
            "hasAccountKey": app.detecting.has_account_key(),
            // Turning it on in the settings alone reads nothing.
            "readsStatuses": app.is_relay_reading_statuses().await.unwrap_or(false),
        });

        if app.detecting.instance.statuses
            && let Ok(unread) = app.unread_statuses(id).await
        {
            body["unreadStatuses"] = unread.into();
        }

        Ok(body)
    }

    pub(super) async fn save_config(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            config: Value,
            revision: String,
        }
        let input: Input = read(input)?;
        let app = &self.app;
        let guild_id = self.guild.id;
        let Some(_saving) = app.dashboard.saving.start(guild_id) else {
            return rejected("This server is already being saved. Try again shortly.");
        };

        let latest = app.settings.latest_guild(guild_id).await?;
        let saved = &latest.data;
        if input.revision != revision(&write(saved)?) {
            return rejected("Configuration changed in another session. Reload before saving.");
        }
        let Ok(mut next) = Guild::read(input.config) else {
            return rejected("The supplied configuration is invalid.");
        };

        let over = next.over_limits(&latest.plan.limits, Some(saved));
        if let Some(issue) = over.into_iter().next() {
            return rejected(issue.message);
        }

        // Dictionaries can hold many words and patterns, which take a while to go through.
        let (checked, problem) = tokio::task::spawn_blocking(move || {
            let problem = next
                .dictionary_problems()
                .into_iter()
                .next()
                .map(|issue| issue.message.to_string());
            let patterns = || find_alt_pattern_problem(&next.detection.alt_patterns);
            let problem = problem.or_else(patterns);
            (next, problem)
        })
        .await
        .map_err(|error| Failure::Other(format!("settings can't be checked: {error}")))?;

        next = checked;
        let registered = &app.detecting.plugins.apps;
        let registered: Vec<String> = registered.iter().map(|app| app.id.clone()).collect();
        let problem =
            problem.or_else(|| plugin_problem(&saved.detection, &next.detection, &registered));
        if let Some(problem) = problem {
            return rejected(problem);
        }

        // It may have been taken away since the page was opened.
        let door = SETTINGS.fresh();
        let admission = app
            .admission(&self.guild, self.actor, &saved.dashboard, door)
            .await?;
        if !admission.access.settings {
            return rejected("Your dashboard access has been revoked.");
        }
        if !admission.access.grants && json!(saved.dashboard) != json!(next.dashboard) {
            return rejected(
                "Only the server owner and administrators can change dashboard access or what \
                 saving settings requires.",
            );
        }

        // A developer who helps out needn't be in the server.
        if !admission.is_developer {
            self.check_editor(saved, &next).await?;
        }

        record_acceptance(&mut next, saved, &self.actor.to_string())?;
        self.check_alerts(saved, &next).await?;
        if self.is_late() {
            return rejected("This save request expired. Reload before retrying.");
        }

        app.settings.replace_guild(guild_id, &next).await?;

        for (action, name) in plugin_changes(&saved.detection.plugins, &next.detection.plugins) {
            self.record(action, name.clone());
            // A disconnected app's keys stop at once.
            if action == Action::PluginAppDisconnected {
                app.disconnect_plugin(guild_id, &name).await?;
            }
        }

        self.delete_unused_webhooks(saved, &next).await;
        let note = if admission.is_developer {
            " as a developer"
        } else {
            ""
        };
        info!(
            "User {} saved server {guild_id}'s settings{note}.",
            self.actor
        );
        let config = write(&next)?;

        Ok(json!({ "revision": revision(&config), "config": config }))
    }

    /// Checks a newly picked channel for alerts. One that was picked before doesn't hold up other
    /// changes, and is checked whenever it's used.
    async fn check_alerts(&self, saved: &Guild, next: &Guild) -> Result<(), Refusal> {
        let place = |guild: &Guild| {
            let webhook = guild.detection.alerts.webhook.as_ref();
            webhook.map(|webhook| (webhook.url.clone(), webhook.channel_id.clone()))
        };
        let Some(webhook) = &next.detection.alerts.webhook else {
            return Ok(());
        };
        if place(saved) == place(next) {
            return Ok(());
        }

        let checked = self.app.check_alert_channel(self.guild.id, webhook, true);

        match checked.await {
            Ok(_) => Ok(()),
            Err(ChannelProblem::NotAgeRestricted) => rejected(NOT_RESTRICTED),
            Err(ChannelProblem::NotOwned) => rejected(
                "Repaint didn't create that webhook, so alerts couldn't carry review buttons. \
                 Choose the alert channel from the list and save.",
            ),
            Err(_) => rejected(
                "Repaint couldn't confirm the AI Auto Moderation alert channel. Choose it again \
                 and save.",
            ),
        }
    }

    /// Adds to the audit log that the user did something.
    pub(super) fn record(&self, action: Action, note: String) {
        self.app.audit.record(Event {
            note: Some(note),
            ..Event::new(self.guild.id, action, Actor::moderator(self.actor))
        });
    }
}

// The webhooks Repaint posts through.

impl Context {
    async fn delete_unused_webhooks(&self, saved: &Guild, next: &Guild) {
        fn all(settings: &Guild) -> Vec<(Webhook, &SavedWebhook)> {
            let webhooks = settings.destinations().into_iter().flatten();
            webhooks
                .filter_map(|saved| Some((Webhook::parse(&saved.url)?, saved)))
                .collect()
        }
        let used = all(next);
        let mut seen: HashSet<_> = used.iter().map(|(webhook, _)| webhook.id).collect();

        for (webhook, place) in all(saved) {
            if !seen.insert(webhook.id) {
                continue;
            }

            if let Err(failure) = self.delete_webhook(&webhook, place).await {
                let place = Place {
                    channel_id: place.channel_id.parse().ok(),
                    ..Place::server(self.guild.id)
                };
                self.app
                    .report(&failure, "Delete an unused dashboard webhook.", place);
            }
        }
    }

    /// Deletes a webhook if it's still the one Repaint made there.
    async fn delete_webhook(&self, webhook: &Webhook, saved: &SavedWebhook) -> Result<(), Failure> {
        let Some(found) = self.app.discord.channel_webhook(webhook.id).await? else {
            return Ok(());
        };

        let is_here = found.guild_id == Some(self.guild.id)
            && found
                .channel_id
                .is_some_and(|id| id.to_string() == saved.channel_id);
        if is_here && self.app.cache.me().is_some_and(|me| found.is_by(&me)) {
            self.app.discord.delete_webhook(webhook.id).await?;
        }

        Ok(())
    }

    /// Gets a webhook of Repaint's in a channel, making one when there's none.
    pub(super) async fn create_webhook(&self, input: &Value) -> Answered {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Input {
            channel_id: ChannelId,
            #[serde(default)]
            age_restricted: bool,
        }
        let Input {
            channel_id,
            age_restricted,
        } = read(input)?;
        let app = &self.app;
        let guild_id = self.guild.id;
        let channel = app.cache.channel(guild_id, channel_id);
        let Some(channel) = channel.filter(|channel| matches!(u8::from(channel.kind), 0 | 5))
        else {
            return rejected("Choose a text or announcement channel belonging to this guild.");
        };

        // A webhook is only handed to someone who could make one there.
        let is_checked = self.settings.data.dashboard.require_editor_permissions
            && !self.admission.is_developer
            && self.guild.owner_id != self.actor;
        if is_checked {
            let editor = self.editor().await?;
            let own = app.cache.channel_permissions(guild_id, channel_id, &editor);
            if !own.is_some_and(|own| own.contains(Permissions::MANAGE_WEBHOOKS)) {
                return rejected(
                    "You can't set up a webhook there, because you need the Manage Webhooks \
                     permission in that channel.",
                );
            }
        }

        if age_restricted && !channel.nsfw {
            return rejected(NOT_RESTRICTED);
        }
        let Some(_working) = app.dashboard.webhooks.start(channel_id) else {
            return rejected("A webhook is being configured. Try again shortly.");
        };

        let webhooks = app.discord.channel_webhooks(channel_id).await?;
        let me = app.cache.me();
        let existing = webhooks.iter().find(|webhook| {
            // Buttons only work on a webhook that Repaint's application owns.
            let is_own = me.as_ref().is_some_and(|me| {
                webhook.application_id == Some(me.application_id)
                    || !age_restricted && webhook.is_by(me)
            });
            is_own && webhook.url().is_some()
        });

        let url = if let Some(url) = existing.and_then(|webhook| webhook.url()) {
            url
        } else {
            if webhooks.len() >= MAX_WEBHOOKS {
                return rejected(
                    "This channel already has 15 webhooks. Remove an unused webhook or choose \
                     another channel.",
                );
            }
            let Some(avatar) = app.own_avatar().await else {
                return rejected("The bot's avatar could not be downloaded.");
            };
            if self.is_late() {
                return rejected("The webhook request expired. Reload before retrying.");
            }

            let body = json!({ "name": "Repaint", "avatar": avatar });

            app.discord.create_webhook(channel_id, &body, None).await?
        };

        Ok(json!({ "channel_id": channel_id, "url": url }))
    }

    /// Lists the server's own AutoMod rules.
    pub(super) async fn native_rules(&self) -> Answered {
        let look_up = async {
            let rules = self.app.discord.automod_rules(self.guild.id).await?;
            let rules = rules.iter().map(|rule| {
                let actions: Vec<_> = rule.actions.iter().map(|action| action.kind).collect();
                json!({
                    "id": rule.id,
                    "name": rule.name,
                    "triggerType": rule.trigger_type,
                    "enabled": rule.enabled,
                    "actions": actions,
                })
            });

            Ok::<Value, Failure>(rules.collect())
        };

        let rules = &self.app.dashboard.native_rules;
        Ok(rules.get(self.guild.id, look_up).await?)
    }
}

// Plans, and the keys that give a server one.

/// Reads a plan's key as someone typed it, and gets what it's saved as.
fn hash_key(code: &str) -> Option<String> {
    let typed: String = code
        .to_uppercase()
        .chars()
        .filter(|character| !character.is_whitespace() && *character != '-')
        .collect();

    // The prefix has letters that are read as digits in the rest.
    let typed = typed
        .strip_prefix("REPAINT")
        .unwrap_or(&typed)
        .replace(['I', 'L'], "1")
        .replace('O', "0");
    let is_key = typed.len() == 20
        && typed
            .bytes()
            .all(|byte| byte != b'U' && (byte.is_ascii_uppercase() || byte.is_ascii_digit()));

    is_key.then(|| hex(&Sha256::digest(typed)))
}

fn read_code(input: &Value) -> Result<Option<String>, Refusal> {
    #[derive(Deserialize)]
    struct Input {
        code: String,
    }
    let Input { code } = read(input)?;
    ensure((1..=64).contains(&length(&code)), "code")?;
    Ok(hash_key(&code))
}

/// Picks the keys that can still be used.
macro_rules! redeemable {
    ($hash:expr, $now:expr) => {
        tier_key::code_hash
            .eq($hash)
            .and(tier_key::revoked_at.is_null())
            .and(
                tier_key::redeemable_until
                    .is_null()
                    .or(tier_key::redeemable_until.assume_not_null().gt($now)),
            )
            .and(tier_key::redemption_count.lt(tier_key::max_redemptions))
    };
}

impl Context {
    async fn plan(&self) -> Result<Value, Failure> {
        type Grant = (i32, i32, TierGrantSource, Timestamp, Option<Timestamp>);

        let guild_id = self.guild.id;
        let id = self.guild.id.to_string();
        let messages = async {
            let usage = self.app.messages.usage(guild_id).await;
            usage
                .map_err(|error| {
                    let operation = "Could not read a guild's message cache usage.";
                    let place = Place::server(guild_id);
                    self.app.report(&error, operation, place);
                })
                .ok()
        };

        let messages = messages.await.map(|usage| {
            let oldest = usage
                .oldest_created_at
                .and_then(|time| Timestamp::from_millisecond(time).ok());
            json!({
                "bytes": usage.bytes,
                "oldestCreatedAt": oldest.map(iso),
                "isFull": usage.full_since.is_some() && usage.full_until.is_none(),
            })
        });

        let connection = &mut self.app.database.get().await?;
        let now = Timestamp::now();
        let grants: Vec<Grant> = tier_grant::table
            .filter(tier_grant::guild_id.eq(&id))
            .filter(tier_grant::revoked_at.is_null())
            .filter(
                tier_grant::expires_at
                    .is_null()
                    .or(tier_grant::expires_at.assume_not_null().gt(now)),
            )
            .order((tier_grant::tier.desc(), tier_grant::created_at))
            .select((
                tier_grant::id,
                tier_grant::tier,
                tier_grant::source,
                tier_grant::created_at,
                tier_grant::expires_at,
            ))
            .load(connection)
            .await?;

        let reports: i64 = message_report::table
            .filter(message_report::guild_id.eq(&id))
            .filter(message_report::status.eq(MessageReportStatus::Pending))
            .count()
            .get_result(connection)
            .await?;

        let requests: i64 = ban_request::table
            .filter(ban_request::guild_id.eq(&id))
            .filter(ban_request::status.eq(BanRequestStatus::Pending))
            .count()
            .get_result(connection)
            .await?;

        let links: i64 = detection_account_link::table
            .filter(detection_account_link::guild_id.eq(&id))
            .count()
            .get_result(connection)
            .await?;
        let profiles: i64 = detection_profile::table
            .filter(detection_profile::guild_id.eq(&id))
            .count()
            .get_result(connection)
            .await?;
        let transcripts = usage(connection, guild_id, UsageKind::Transcripts).await?;
        let media = usage(connection, guild_id, UsageKind::Media).await?;
        let detection = usage(connection, guild_id, UsageKind::Detection).await?;

        let plan = &self.settings.plan;
        let limits: Map<String, Value> = Limit::ALL
            .iter()
            .map(|limit| {
                let definition = limit.definition();
                let value = plan.limits.get(*limit);
                let upgrade = limit
                    .tier_above(value)
                    .map(|tier| json!({ "tierName": tier.name(), "value": limit.on(tier) }));
                let described = json!({
                    "kind": definition.kind,
                    "label": definition.label,
                    "unit": definition.unit,
                    "value": value,
                    "upgrade": upgrade,
                });

                (limit.key().to_owned(), described)
            })
            .collect();

        let grants = grants.into_iter().map(|(id, tier, source, created, ends)| {
            json!({
                "id": id,
                "tier": tier,
                "source": source.name(),
                "createdAt": iso(created),
                "expiresAt": ends.map(iso),
            })
        });

        Ok(json!({
            "tier": plan.tier.id(),
            "tierName": plan.tier.name(),
            "limits": limits,
            "grants": grants.collect::<Value>(),
            "records": {
                "open_message_reports": reports,
                "pending_ban_requests": requests,
                "account_links": links,
                "account_fingerprints": profiles,
            },
            "storage": {
                "messages": messages,
                "transcripts": { "bytes": transcripts },
                "media": { "bytes": media },
                "detection": { "bytes": detection },
            },
        }))
    }

    pub(super) async fn preview_plan(&self, input: &Value) -> Answered {
        let Some(hash) = read_code(input)? else {
            return Ok(Value::Null);
        };

        let mut connection = self.app.database.get().await?;
        let found: Option<(i32, Option<i64>)> = tier_key::table
            .filter(redeemable!(hash, Timestamp::now()))
            .select((tier_key::tier, tier_key::grant_duration_ms))
            .first(&mut connection)
            .await
            .optional()?;

        Ok(found.map_or(Value::Null, |(tier, duration)| {
            json!({
                "tier": tier,
                "tierName": known_tier(tier).name(),
                "durationMs": duration,
                "currentTier": self.settings.plan.tier.id(),
            })
        }))
    }

    pub(super) async fn redeem_plan(&self, input: &Value) -> Answered {
        let Some(hash) = read_code(input)? else {
            return Ok(Value::Null);
        };

        let guild_id = self.guild.id.to_string();
        let actor = self.actor.to_string();

        let mut connection = self.app.database.get().await?;
        let granted: Option<(Tier, Option<Timestamp>)> = connection
            .transaction(async |connection| {
                let now = Timestamp::now();

                // Counting it and checking that it's left happen at once, so a key can't be used
                // more often than it allows.
                let key: Option<(i32, i32, Option<i64>, Option<String>)> =
                    diesel::update(tier_key::table.filter(redeemable!(&hash, now)))
                        .set(tier_key::redemption_count.eq(tier_key::redemption_count + 1))
                        .returning((
                            tier_key::id,
                            tier_key::tier,
                            tier_key::grant_duration_ms,
                            tier_key::note,
                        ))
                        .get_result(connection)
                        .await
                        .optional()?;
                let Some((key_id, tier, duration, note)) = key else {
                    return Ok(None);
                };

                let tier = known_tier(tier);
                let ends = duration.and_then(|duration| {
                    let duration = SignedDuration::from_millis(duration);
                    now.checked_add(duration).ok()
                });
                let id = next_id(connection, &guild_id, CountedTable::TierGrant).await?;
                diesel::insert_into(tier_grant::table)
                    .values((
                        tier_grant::id.eq(id),
                        tier_grant::guild_id.eq(&guild_id),
                        tier_grant::tier.eq(i32::from(tier.id())),
                        tier_grant::source.eq(TierGrantSource::Key),
                        tier_grant::key_id.eq(key_id),
                        tier_grant::granted_by.eq(&actor),
                        tier_grant::note.eq(note),
                        tier_grant::expires_at.eq(ends),
                    ))
                    .execute(connection)
                    .await?;

                // Every program loads the server's settings again, and its plan with them.
                diesel::sql_query("SELECT pg_notify($1, $2)")
                    .bind::<diesel::sql_types::Text, _>(GUILD_CHANGED)
                    .bind::<diesel::sql_types::Text, _>(&guild_id)
                    .execute(connection)
                    .await?;

                Ok::<_, Failure>(Some((tier, ends)))
            })
            .await?;

        self.app.settings.forget_guild(self.guild.id);

        Ok(granted.map_or(Value::Null, |(tier, ends)| {
            json!({ "tier": tier.id(), "tierName": tier.name(), "expiresAt": ends.map(iso) })
        }))
    }
}

// Plugin apps, their keys and where they're told about cases.

fn refused(message: impl Into<String>) -> Answered {
    Ok(json!({ "status": "refused", "message": message.into() }))
}

fn done(done: bool, message: &str) -> Answered {
    Ok(json!({ "done": done, "message": message }))
}

fn is_key_id(id: &str) -> bool {
    (8..=32).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
}

impl Context {
    /// Gets a connected app, as far as the server's plan reaches.
    fn connected_app(&self, id: &str) -> Option<&repaint_config::guild::PluginApp> {
        let detection = &self.settings.data.detection;
        let limit = self.settings.limit(Limit::PluginApps);
        let limit = usize::try_from(limit).unwrap_or_default();
        let mut apps = detection.plugins.apps.iter().take(limit);
        apps.find(|app| app.id == id)
    }

    pub(super) async fn plugins(&self) -> Answered {
        let app = &self.app;
        let guild_id = self.guild.id;
        let (keys, states, webhooks) = tokio::try_join!(
            app.plugin_keys(guild_id),
            app.plugin_states(guild_id),
            app.plugin_webhooks(guild_id)
        )?;
        let connected = &self.settings.data.detection.plugins.apps;
        let mut ids: Vec<&str> = Vec::new();
        let named = connected.iter().map(|app| &app.id);
        for id in named.chain(keys.iter().map(|key| &key.app_id)) {
            if !ids.contains(&id.as_str()) {
                ids.push(id);
            }
        }

        let mut apps = Vec::with_capacity(ids.len());
        for id in ids {
            let state = states.get(id);
            let webhook = webhooks.get(id).map(|webhook| {
                json!({
                    "url": webhook.url,
                    "deliveredAt": milliseconds(webhook.delivered_at),
                    "failedAt": milliseconds(webhook.failed_at),
                    "failure": webhook.failure,
                })
            });

            let kinds = app.plugin_kinds(guild_id, id).await?;
            let kinds = kinds.iter().map(|kind| {
                json!({
                    "kind": kind.kind,
                    "version": kind.version,
                    "label": kind.label,
                    "description": kind.description,
                    "display": kind.display,
                    "fields": kind.fields,
                    "weight": kind.weight,
                    "expiresAfter": kind.expires_after,
                })
            });

            let keys = keys.iter().filter(|key| key.app_id == id).map(|key| {
                json!({
                    "id": key.id,
                    "name": key.name,
                    "kinds": key.kinds(),
                    "requestsPerMinute": key.requests_per_minute,
                    "createdAt": key.created_at.as_millisecond(),
                    "createdBy": key.created_by,
                    "expiresAt": milliseconds(key.expires_at),
                    "revokedAt": milliseconds(key.revoked_at),
                    "lastUsedAt": milliseconds(key.last_used_at),
                    "lastIp": key.last_ip,
                })
            });

            apps.push(json!({
                "id": id,
                "webhook": webhook,
                "heardAt": milliseconds(state.map(|state| state.heard_at)),
                "signalAt": milliseconds(state.and_then(|state| state.signal_at)),
                "accepted": state.map_or(0, |state| state.accepted),
                "refused": state.map_or(0, |state| state.refused),
                "kinds": kinds.collect::<Value>(),
                "keys": keys.collect::<Value>(),
            }));
        }

        let registered = app
            .detecting
            .plugins
            .apps
            .iter()
            .map(|app| json!({ "id": app.id, "name": app.name }));

        Ok(json!({
            "registered": registered.collect::<Value>(),
            "appLimit": self.settings.limit(Limit::PluginApps),
            "requestLimit": self.settings.limit(Limit::ApiRequestsPerMinute),
            "canSetWebhooks": app.plugins.secret_key().is_some(),
            "apps": apps,
        }))
    }

    pub(super) async fn create_plugin_key(&self, app_id: &str, input: &Value) -> Answered {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Input {
            name: String,
            kinds: Vec<String>,
            requests_per_minute: Option<i32>,
        }
        let input: Input = read(input)?;
        let name = input.name.trim().to_owned();
        ensure((1..=40).contains(&length(&name)), "name")?;
        ensure(input.kinds.len() <= 30, "kinds")?;

        let asked = input.requests_per_minute;
        let is_rate = asked.is_none_or(|asked| (1..=100_000).contains(&asked));
        ensure(is_rate, "requestsPerMinute")?;

        let app = &self.app;
        let guild_id = self.guild.id;
        let Some(connected) = self.connected_app(app_id) else {
            return refused("Connect the app and save before making it a key.");
        };

        let registered = &app.detecting.plugins.apps;
        if !app_id.starts_with("own.") && !registered.iter().any(|app| app.id == app_id) {
            return refused("This Repaint instance no longer registers that app.");
        }

        let declared = app.plugin_kinds(guild_id, app_id).await?;
        let is_known = |kind: &String| {
            declared.iter().any(|own| own.kind == *kind)
                || connected.kinds.iter().any(|own| own.kind == *kind)
        };
        if !input.kinds.iter().all(is_known) {
            return refused("A key can only be limited to kinds the app has declared.");
        }

        let limit = self.settings.limit(Limit::ApiRequestsPerMinute);
        if asked.is_some_and(|asked| i64::from(asked) > limit) {
            return refused(format!(
                "This server's plan allows {limit} requests a minute."
            ));
        }

        let mut kinds = input.kinds;
        let mut seen = HashSet::new();
        kinds.retain(|kind| seen.insert(kind.clone()));
        let scope = KeyScope {
            name,
            kinds,
            requests_per_minute: asked,
        };
        let issued = app.create_plugin_key(guild_id, app_id, &scope, self.actor);
        let Issued::Key { id, key } = issued.await? else {
            return refused("This app has as many keys as it may. Revoke one first.");
        };

        self.record(Action::PluginKeyMade, format!("{app_id}, key {id}"));

        Ok(json!({ "status": "issued", "key": key, "keyId": id }))
    }

    pub(super) async fn rotate_plugin_key(&self, key_id: &str, input: &Value) -> Answered {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Input {
            overlap_hours: i64,
        }
        const MISSING: &str =
            "That key can't be rotated. It may be revoked, or already on its way out.";

        let Input { overlap_hours } = read(input)?;
        ensure((0..=720).contains(&overlap_hours), "overlapHours")?;
        ensure(is_key_id(key_id), "keyId")?;

        let app = &self.app;
        let guild_id = self.guild.id;
        let keys = app.plugin_keys(guild_id).await?;
        let Some(key) = keys.iter().find(|key| key.id == key_id) else {
            return refused(MISSING);
        };

        let overlap = SignedDuration::from_hours(overlap_hours);
        let issued = app.rotate_plugin_key(guild_id, key_id, overlap, self.actor);

        match issued.await? {
            Issued::NotFound => refused(MISSING),
            Issued::TooMany => {
                refused("This app has as many working keys as it may. Revoke one first.")
            }
            Issued::Key { id, key: new } => {
                let note = format!("{}, key {key_id} replaced by {id}", key.app_id);
                self.record(Action::PluginKeyRotated, note);
                Ok(json!({ "status": "issued", "key": new, "keyId": id }))
            }
        }
    }

    pub(super) async fn revoke_plugin_key(&self, key_id: &str) -> Answered {
        ensure(is_key_id(key_id), "keyId")?;
        if !self.app.revoke_plugin_key(self.guild.id, key_id).await? {
            return done(false, "That key was already revoked, or isn't there.");
        }
        self.record(Action::PluginKeyRevoked, format!("Key {key_id}"));
        done(true, "Revoked the key. It stopped working at once.")
    }

    pub(super) async fn set_plugin_webhook(&self, app_id: &str, input: &Value) -> Answered {
        #[derive(Deserialize)]
        struct Input {
            url: String,
        }
        let Input { url } = read(input)?;
        ensure((1..=500).contains(&length(&url)), "url")?;
        let Some(key) = self.app.plugins.secret_key() else {
            return refused(
                "This Repaint instance hasn't set the key webhook secrets are kept under.",
            );
        };
        if self.connected_app(app_id).is_none() {
            return refused("Connect the app and save before giving it an address.");
        }

        let address = match read_address(&url) {
            Ok(address) => address,
            Err(problem) => return refused(problem),
        };
        let secret = new_signing_secret()?;
        let sealed = key.seal(&secret)?;
        let webhook = (address.as_str(), sealed.as_str());
        let change = self
            .app
            .save_plugin_webhook(self.guild.id, app_id, webhook, self.actor)
            .await?;
        let change = match change {
            WebhookChange::Set => "address set",
            WebhookChange::Changed => "address changed",
            WebhookChange::NewSecret => "signing secret replaced",
        };
        self.record(Action::PluginWebhookSet, format!("{app_id}, {change}"));

        Ok(json!({ "status": "set", "secret": secret }))
    }

    pub(super) async fn remove_plugin_webhook(&self, app_id: &str) -> Answered {
        let removed = self.app.remove_plugin_webhook(self.guild.id, app_id);
        if !removed.await? {
            return done(false, "There was no address to remove.");
        }
        self.record(Action::PluginWebhookRemoved, app_id.to_owned());
        done(true, "Removed the address. Nothing more is sent to it.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_plan_keys() {
        let hash = hash_key("REPAINT-ABCDE-FGHJK-MNPQR-STVW1").unwrap();
        assert_eq!(hash_key(" repaint abcde fghjk mnpqr stvwl"), Some(hash));
        assert_eq!(hash_key("REPAINT-ABCDE-FGHJK-MNPQR-STVWU"), None);
        assert_eq!(hash_key("ABCDE"), None);
    }
}
