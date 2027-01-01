use std::{cmp::Reverse, collections::HashMap, sync::Arc};

use repaint_config::{
    Guild, Issue, Settings as _, commands::BUILT_IN_COMMANDS, detection::RiskCheck, tiers::Limit,
};
use repaint_responses::{Object, Rendered};
use repaint_service::error;
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    lib::{
        discord::DiscordError,
        handling::{
            Asker, Command, Component, CustomId, Failure, IncomingMessage, Interaction, Reply,
            confirm_row,
        },
        settings::DEFAULT,
        utils::{ChannelId, GuildId, RoleId, UserId},
        variables::object,
    },
};

pub const TEMPLATE: Command = Command {
    name: "template",
    description: "Wipe a server you own and rebuild it as a test server, with Repaint's settings pointed at it.",
    on_message: Some(|app, message, _, _| Box::pin(ask(app, message))),
    ..Command::BASE
};

pub const TEMPLATE_BUTTON: Component = Component {
    id: CustomId::StartsWith("template:"),
    run: |app, interaction, _| Box::pin(answer(app, interaction)),
};

const OWNER_ONLY: &str =
    "Only this server's owner can run the template, so it can never wipe a server by mistake.";

/// Why things change, for the server's audit log.
const REASON: Option<&str> = Some("Test server template applied by a Repaint developer.");

const MODERATOR: &str = "Moderator";
const IMMUNITY: &str = "Immunity Role";

struct RolePlan {
    name: &'static str,
    color: u32,
    hoist: bool,
    permissions: Permissions,
}

/// The roles, highest first. Each Access role opens one category.
const ROLES: [RolePlan; 6] = {
    const fn role(name: &'static str, color: u32, hoist: bool) -> RolePlan {
        RolePlan {
            name,
            color,
            hoist,
            permissions: Permissions::empty(),
        }
    }
    [
        RolePlan {
            permissions: Permissions::KICK_MEMBERS
                .union(Permissions::BAN_MEMBERS)
                .union(Permissions::MODERATE_MEMBERS)
                .union(Permissions::MANAGE_MESSAGES)
                .union(Permissions::MANAGE_NICKNAMES)
                .union(Permissions::VIEW_AUDIT_LOG),
            ..role(MODERATOR, 0x5865f2, true)
        },
        role(IMMUNITY, 0xf1c40f, true),
        role("Infractions Access", 0xe67e22, false),
        role("Reports Access", 0x2ecc71, false),
        role("Lockdown Access", 0xe74c3c, false),
        role("AutoMod Access", 0x9b59b6, false),
    ]
};

/// Who sees a channel.
#[derive(Clone, Copy, PartialEq)]
enum Viewers {
    Everyone,
    Moderators,
    /// Moderators, and whoever has this role.
    Role(&'static str),
}

struct ChannelPlan {
    name: &'static str,
    topic: &'static str,
    /// Whether only moderators see it, whoever sees its category.
    is_hidden: bool,
    nsfw: bool,
}

const fn open(name: &'static str, topic: &'static str) -> ChannelPlan {
    ChannelPlan {
        name,
        topic,
        is_hidden: false,
        nsfw: false,
    }
}

const fn hidden(name: &'static str, topic: &'static str) -> ChannelPlan {
    ChannelPlan {
        is_hidden: true,
        ..open(name, topic)
    }
}

/// The categories, with their channels.
const LAYOUT: [(&str, Viewers, &[ChannelPlan]); 6] = [
    (
        "Start Here",
        Viewers::Everyone,
        &[open("start-here", "Which role opens which test category.")],
    ),
    (
        "Logs",
        Viewers::Moderators,
        &[
            open(
                "moderation-logs",
                "Infractions, evidence and quick actions.",
            ),
            open("message-logs", "Deleted, edited and bulk-deleted messages."),
            open(
                "server-logs",
                "Members, roles, channels, join protection and the name filter.",
            ),
            open(
                "automod-logs",
                "AutoMod actions and AI Auto Moderation activity.",
            ),
        ],
    ),
    (
        "Infraction Testing",
        Viewers::Role("Infractions Access"),
        &[
            open(
                "infractions",
                "Warn, mute, kick and ban, and the infraction commands.",
            ),
            open("quick-actions", "Reaction-triggered mutes and purges."),
        ],
    ),
    (
        "Report Testing",
        Viewers::Role("Reports Access"),
        &[
            open(
                "report-here",
                "Post messages to report, and request bans from here.",
            ),
            hidden("report-review", "Message reports waiting for review."),
            hidden("ban-request-review", "Ban requests waiting for review."),
        ],
    ),
    (
        "Lockdown Testing",
        Viewers::Role("Lockdown Access"),
        &[
            open("lockdown-one", "Locked by a server lockdown."),
            open("lockdown-two", "Locked by a server lockdown."),
            open("slowmode", "Slowmode and Adaptive Slowmode."),
        ],
    ),
    (
        "AutoMod Testing",
        Viewers::Role("AutoMod Access"),
        &[
            open(
                "automod",
                "Trigger AutoMod rules and AI Auto Moderation here.",
            ),
            ChannelPlan {
                // Alerts need an age-restricted channel.
                nsfw: true,
                ..hidden(
                    "detection-alerts",
                    "AI Auto Moderation alerts. Age-restricted, as alerts require.",
                )
            },
        ],
    ),
];

/// The channels something posts to through a webhook. Each has one, which its settings share.
const WEBHOOK_CHANNELS: [&str; 7] = [
    "moderation-logs",
    "message-logs",
    "server-logs",
    "automod-logs",
    "report-review",
    "ban-request-review",
    "detection-alerts",
];

/// Gets the channel where a kind of log goes.
fn log_channel(kind: &str) -> &'static str {
    match kind {
        "infractions"
        | "evidence"
        | "quick_mutes"
        | "quick_purges"
        | "quick_mute_results"
        | "quick_purge_results"
        | "reports"
        | "ban_requests"
        | "ban_request_results" => "moderation-logs",
        "messages" => "message-logs",
        "automod" | "detection" => "automod-logs",
        _ => "server-logs",
    }
}

/// Matched as whole words, so "class" doesn't count.
/// shortcut: swears only, no slurs, add those in the dashboard's dictionary if a test needs them.
const SWEARS: [&str; 20] = [
    "fuck",
    "fucking",
    "fucker",
    "motherfucker",
    "shit",
    "bullshit",
    "bitch",
    "asshole",
    "bastard",
    "dick",
    "dickhead",
    "cunt",
    "cock",
    "pussy",
    "whore",
    "slut",
    "wanker",
    "twat",
    "prick",
    "douchebag",
];

/// The checks that work without lists or rules of their own.
const RISK_CHECKS: [RiskCheck; 7] = [
    RiskCheck::YoungAccount,
    RiskCheck::QuickReturn,
    RiskCheck::JoinWave,
    RiskCheck::CopyPaste,
    RiskCheck::MassMention,
    RiskCheck::ChannelSpike,
    RiskCheck::FlagSurge,
];

/// A wipe that waits to be confirmed.
pub struct PendingTemplate {
    developer_id: UserId,
}

fn text(content: &str) -> Object {
    object!({ "content": content, "allowed_mentions": { "parse": [] } })
}

fn reply(content: &str) -> Reply {
    let message = Rendered::Ready {
        body: text(content),
        shortened: false,
    };
    Reply::new(message, repaint_responses::Kind::Normal)
}

/// Asks before wiping the server.
async fn ask(app: &Arc<App>, message: &IncomingMessage) -> Result<Reply, Failure> {
    let guild_id = message.guild_id;
    if app.discord.guild_owner(guild_id).await? != message.author.id {
        return Ok(reply(OWNER_ONLY));
    }
    // With it, Repaint can delete everything and see every channel it creates.
    let myself = app.myself(guild_id).await?;
    let permissions = app.cache.permissions(guild_id, &myself);
    if !permissions.contains(Permissions::ADMINISTRATOR) {
        return Ok(reply(
            "Give Repaint the Administrator permission in this server first.",
        ));
    }

    let mut body = text(
        "**This deletes every channel and every role Repaint can delete in this server, and resets its Repaint settings.** It then rebuilds the server as a test server. Only use it in a throwaway server.",
    );
    let (confirm, cancel) = (
        format!("template:confirm:{}", message.id),
        format!("template:cancel:{}", message.id),
    );
    let buttons = confirm_row("Wipe and rebuild", &confirm, &cancel);
    body.insert("components".to_owned(), json!([buttons]));
    let pending = PendingTemplate {
        developer_id: message.author.id,
    };
    let asker = Asker::Message(message);
    app.ask(
        asker,
        |app| &app.templates,
        pending,
        body,
        |_, _| {
            Some(text(
                "This template confirmation expired. Run the command again.",
            ))
        },
    )
    .await?;
    Ok(Reply::none())
}

/// Wipes and rebuilds the server, or doesn't.
async fn answer(app: &Arc<App>, interaction: &Arc<Interaction>) -> Result<Reply, Failure> {
    let unreadable = || Failure::Other("the button can't be read".to_owned());
    let (_, rest) = interaction
        .custom_id
        .split_once(':')
        .ok_or_else(unreadable)?;
    let (answer, id) = rest.split_once(':').ok_or_else(unreadable)?;
    let id: u64 = id.parse().map_err(|_| unreadable())?;
    let (guild_id, user_id) = (interaction.guild_id, interaction.member.id());

    let pending = app.templates.get(id);
    if pending.is_some_and(|pending| pending.developer_id != user_id) {
        return Ok(reply(
            "Only the developer who ran the command can answer it.",
        ));
    }
    // Taken before anything else, so pressing twice can't wipe the server twice.
    let pending = app.templates.take(id);
    app.discord.defer_update(interaction).await?;

    let refusal = if pending.is_none() {
        Some("This confirmation expired.")
    } else if answer != "confirm" {
        Some("Cancelled. Nothing changed.")
    } else if app.discord.guild_owner(guild_id).await? != user_id {
        // They may have handed the server over meanwhile.
        Some(OWNER_ONLY)
    } else {
        None
    };
    if let Some(refusal) = refusal {
        return Ok(reply(refusal).with_rows(Vec::new()));
    }

    let mut body = text("Wiping and rebuilding the server…");
    body.insert("components".to_owned(), json!([]));
    let _ = app.discord.edit_reply(interaction, &body, &[]).await;

    if let Err(failure) = rebuild(app, guild_id, user_id).await {
        error!("The test server template failed in server {guild_id}: {failure}.");
        // The channel it was run from is likely gone.
        let content = format!(
            "The test server template failed partway in `{guild_id}`: {failure}. Run it again to start over."
        );
        let _ = app.discord.message_user(user_id, &text(&content)).await;
    }
    Ok(Reply::none())
}

/// Wipes the server, creates the template's roles and channels, and points the settings at them.
async fn rebuild(app: &Arc<App>, guild_id: GuildId, developer_id: UserId) -> Result<(), Failure> {
    let discord = &app.discord;
    let mut problems = Vec::new();

    for channel in discord.guild_channels(guild_id).await? {
        if let Err(error) = discord.delete_channel(channel.id, REASON).await {
            let name = channel.name.unwrap_or_default();
            problems.push(format!("Couldn't delete #{name}: {error}"));
        }
    }

    let my_id = app.myself(guild_id).await?.id();
    let myself = discord.fresh_member(guild_id, my_id).await?;
    let own = myself
        .map(|myself| myself.roles.clone())
        .unwrap_or_default();
    let roles = discord.guild_roles(guild_id).await?;
    // Of two in the same position, the older one is higher.
    let rank = |position: i64, id: RoleId| (position, Reverse(id));
    let highest = roles
        .iter()
        .filter(|role| own.contains(&role.id))
        .map(|role| rank(role.position, role.id))
        .max();
    for role in &roles {
        // Nobody can delete @everyone, or the roles of bots and integrations.
        if role.id.get() == guild_id.get() || role.managed {
            continue;
        }
        if highest.is_none_or(|highest| highest <= rank(role.position, role.id)) {
            problems.push(format!(
                "Kept @{}: it's above or at Repaint's highest role.",
                role.name
            ));
        } else if let Err(error) = discord.delete_role(guild_id, role.id, REASON).await {
            problems.push(format!("Couldn't delete @{}: {error}", role.name));
        }
    }

    let mut roles = HashMap::new();
    // A new role goes just above @everyone, so the lowest is created first.
    for plan in ROLES.iter().rev() {
        let body = json!({
            "name": plan.name, "color": plan.color, "hoist": plan.hoist, "mentionable": true,
            "permissions": plan.permissions.bits().to_string(),
        });
        let role = discord.create_role(guild_id, &body, REASON).await?;
        roles.insert(plan.name, role.id);
    }

    let channels = create_channels(app, guild_id, &roles).await?;
    let mut webhooks = HashMap::new();
    let avatar = app.own_avatar().await;
    for name in WEBHOOK_CHANNELS {
        let mut body = json!({ "name": "Repaint" });
        if let Some(avatar) = &avatar {
            body["avatar"] = avatar.as_str().into();
        }
        let channel_id = channels[name];
        let url = discord.create_webhook(channel_id, &body, REASON).await?;
        webhooks.insert(name, json!({ "url": url, "channel_id": channel_id }));
    }

    let flow_limit = app.settings.guild(guild_id).await?;
    let flow_limit = flow_limit.limit(Limit::DetectionFlows) as usize;
    let settings = build_settings(&roles, &channels, &webhooks, flow_limit);
    let settings = settings.map_err(|issues| {
        let messages: Vec<_> = issues.into_iter().map(|issue| issue.message).collect();
        Failure::Other(format!("its settings are wrong: {}", messages.join(" ")))
    })?;
    app.settings.replace_guild(guild_id, &settings).await?;

    let body = object!({
        "content": describe(developer_id, &problems),
        "allowed_mentions": { "users": [developer_id] },
    });
    discord
        .create_message(channels["start-here"], &body, &[])
        .await?;
    Ok(())
}

async fn create_channels(
    app: &App,
    guild_id: GuildId,
    roles: &HashMap<&'static str, RoleId>,
) -> Result<HashMap<&'static str, ChannelId>, DiscordError> {
    let overwrites = |viewers| {
        let view = Permissions::VIEW_CHANNEL.bits().to_string();
        let role = match viewers {
            Viewers::Everyone => return json!([]),
            Viewers::Moderators => None,
            Viewers::Role(name) => Some(name),
        };
        let viewers = [Some(MODERATOR), role].into_iter().flatten();
        let allowed = viewers.map(|name| json!({ "id": roles[name], "type": 0, "allow": view }));
        let everyone = json!({ "id": guild_id, "type": 0, "deny": view });
        std::iter::once(everyone).chain(allowed).collect()
    };

    let mut created = HashMap::new();
    for (name, viewers, channels) in LAYOUT {
        let body = json!({
            "name": name, "type": 4, "permission_overwrites": overwrites(viewers),
        });
        let category = app.discord.create_channel(guild_id, &body, REASON).await?;
        for plan in channels {
            let viewers = if plan.is_hidden {
                Viewers::Moderators
            } else {
                viewers
            };
            let body = json!({
                "name": plan.name, "type": 0, "topic": plan.topic, "nsfw": plan.nsfw,
                "parent_id": category.id, "permission_overwrites": overwrites(viewers),
            });
            let channel = app.discord.create_channel(guild_id, &body, REASON).await?;
            created.insert(plan.name, channel.id);
        }
    }
    Ok(created)
}

/// Makes settings with every feature on, pointed at the template's channels and roles.
fn build_settings(
    roles: &HashMap<&str, RoleId>,
    channels: &HashMap<&str, ChannelId>,
    webhooks: &HashMap<&str, Value>,
    flow_limit: usize,
) -> Result<Guild, Vec<Issue>> {
    let moderator = json!([roles[MODERATOR]]);
    let immunity = json!([roles[IMMUNITY]]);
    let automod = json!([channels["automod"]]);
    let mut data = DEFAULT.clone();

    if let Some(logging) = data["logging"].as_object_mut() {
        for (kind, log) in logging {
            log["webhooks"] = json!([webhooks[log_channel(kind)]]);
        }
    }
    data["dashboard"]["moderation_roles"] = moderator.clone();
    data["infractions"]["immune_roles"]["global"] = immunity.clone();

    for (feature, channel) in [
        ("message_reports", "report-review"),
        ("ban_requests", "ban-request-review"),
    ] {
        let feature = &mut data[feature];
        feature["enabled"] = true.into();
        feature["webhook"] = webhooks[channel].clone();
        feature["reviewer_roles"] = moderator.clone();
        feature["immune_roles"] = immunity.clone();
    }
    for action in ["mutes", "purges"] {
        let action = &mut data["quick_actions"][action];
        action["enabled"] = true.into();
        action["allowed_roles"] = moderator.clone();
    }
    data["lockdown"]["lockdown_channels"] =
        json!([channels["lockdown-one"], channels["lockdown-two"]]);
    data["lockdown"]["locked_roles"] = json!([roles["Lockdown Access"]]);
    for command in BUILT_IN_COMMANDS
        .iter()
        .filter(|command| command.is_off_by_default)
    {
        data["commands"]["overrides"][command.name] = json!({ "enabled": true });
    }
    data["highlights"]["enabled"] = true.into();

    let joins = json!({
        "screen_joins": true, "blocked_username_pattern_dictionaries": ["blocked-names"],
        "confusables": true, "hidden_characters": true, "leetspeak": true,
        "spaced_letters": true,
        // Who fails is logged and not kicked, so test accounts can still join.
        "screening_action": "None",
    });
    for (name, value) in joins.as_object().into_iter().flatten() {
        data["join_protection"][name] = value.clone();
    }
    data["adaptive_slowmode"]["groups"] = json!([{
        "type": "Automatic", "name": "Slowmode Testing", "channels": [channels["slowmode"]],
        "maximum_slowmode_ms": 30_000, "sensitivity": "Normal", "minimum_messages": 15,
    }]);
    data["dictionaries"] = json!([
        { "type": "Words", "id": "swears", "name": "Swears", "entries": SWEARS },
        {
            "type": "Patterns", "id": "blocked-names", "name": "Blocked Names",
            "entries": ["^blockme"],
        },
    ]);

    // Also catches "fμck", "f.u.c.k" and the like, to test ways around a filter.
    let swears = json!({
        "type": "Words", "word_dictionaries": ["swears"], "match": "WholeWord",
        "case_sensitive": false, "normalize": true, "confusables": true,
        "hidden_characters": true, "leetspeak": true, "spaced_letters": true,
    });
    let rule = |priority: u8, id: &str, name: &str, cooldown: u32, triggers, actions| {
        json!({
            "id": id, "name": name, "enabled": true, "priority": priority, "match": "Any",
            "stop_processing": true, "affects_webhooks": false, "affects_administrators": false,
            "cooldown_ms": cooldown,
            // Only in one channel, so filters don't get in the way of testing other features.
            "scope": {
                "include_channels": automod, "exclude_channels": [],
                "include_roles": [], "exclude_roles": immunity,
                "include_users": [], "exclude_users": [],
            },
            "triggers": triggers, "actions": actions,
        })
    };
    let punish = |warn: Value, mute: Value| {
        json!([
            { "type": "Delete" },
            {
                "type": "CreateInfractions", "warn": warn, "mute": mute, "kick": null,
                "ban": null,
            },
        ])
    };
    let spam = json!([
        { "type": "MessageSpam", "amount": 5, "within_ms": 5_000 },
        { "type": "DuplicateSpam", "amount": 3, "within_ms": 10_000, "case_sensitive": false },
        {
            "type": "Mentions", "maximum": 5, "count_roles": true, "count_everyone": true,
            "count_duplicates": false,
        },
    ]);
    let warn = json!({ "reason": "Swearing.", "duration": null, "notify_target": null });
    let mute = json!({ "reason": "Spamming.", "duration": "5m", "notify_target": null });
    let rules = &mut data["automod"];
    rules["dehoist_names"] = true.into();
    rules["dehoist_exempt_roles"] = immunity.clone();
    rules["rules"] = json!([
        rule(
            0,
            "swears",
            "Swears",
            0,
            json!([swears]),
            punish(warn, Value::Null)
        ),
        rule(1, "spam", "Spam", 10_000, spam, punish(Value::Null, mute)),
        rule(
            2,
            "caps",
            "Caps",
            0,
            json!([{ "type": "Caps", "percentage": 80, "minimum_characters": 10 }]),
            json!([{ "type": "Delete" }]),
        ),
    ]);
    rules["name_rules"] = json!([{
        "id": "name-swears", "name": "Swears in names", "enabled": true, "priority": 0,
        "match": "Any", "stop_processing": true, "affects_administrators": false,
        "scope": {
            "include_roles": [], "exclude_roles": immunity, "include_users": [],
            "exclude_users": [],
        },
        "triggers": [swears], "actions": [{ "type": "Rename" }],
    }]);

    let detection = &mut data["detection"];
    detection["enabled"] = true.into();
    detection["reviewer_roles"] = moderator.clone();
    detection["alerts"]["webhook"] = webhooks["detection-alerts"].clone();
    detection["alerts"]["mention_roles"] = moderator;
    detection["risk_analysis"]["peaks"]["webhook"] = webhooks["automod-logs"].clone();
    let analysis = &mut detection["content_analysis"];
    analysis["include_channels"] = automod.clone();
    analysis["immune_roles"] = immunity.clone();
    analysis["filter_bypass"]["enabled"] = true.into();
    analysis["filter_bypass"]["word_dictionaries"] = json!(["swears"]);
    // Only a test would have this rule, so a hit plainly means that it all works.
    analysis["custom_signals"] = json!([{
        "id": "dolphin_shaming", "name": "Dolphin Shaming",
        "instructions": "Flag messages that insult, mock or shame dolphins, such as calling them stupid, ugly or overrated. Praise or neutral facts about dolphins don't count.",
        "enabled": true, "cutoff": 2, "weight": 100, "min_confidence": 0, "expires_after": "24h",
        "ask_when": "", "only_when_asked": false, "reads": "messages",
    }]);

    let mut settings = Guild::read(data)?;
    // These also add the flows that the signals need.
    settings.detection.set_content_scanning(true, flow_limit);
    for check in RISK_CHECKS {
        settings.detection.set_risk_check(check, true, flow_limit);
    }
    Ok(settings)
}

/// Explains the new server to whoever asked for it.
fn describe(developer_id: UserId, problems: &[String]) -> String {
    let mut text = format!(
        "<@{developer_id}> The test server is ready. Give yourself or a test account these roles:
- **Moderator**: sees every category, reviews reports, ban requests and AI Auto Moderation cases, and opens the moderation dashboard.
- **Immunity Role**: immune to infractions, reports, ban requests, dehoisting and content analysis.
- **Infractions Access**, **Reports Access**, **Lockdown Access**, **AutoMod Access**: each opens its test category. Lockdown locks Lockdown Access in #lockdown-one and #lockdown-two.


Every feature is on and points here:
- **#automod**: swears are deleted with a warning, spam and mass mentions get a 5 minute mute, and all-caps messages are deleted. AI Auto Moderation scans it for swears spelled to dodge the filter, and for **Dolphin Shaming**, a test-only rule (try \"dolphins are stupid\").
- **#slowmode**: Adaptive Slowmode turns on when it gets busy. **#quick-actions**: Moderator can mute and purge with reactions.
- Names with swears are renamed, and joins whose name starts with \"blockme\" fail screening. Screening only logs, so test accounts can still join.
- AutoMod and AI Auto Moderation skip Administrators and Immunity Role, so test them from an account without either."
    );

    if !problems.is_empty() {
        text += "\n\n**Left as it was:**";
        for problem in problems.iter().take(10) {
            text += &format!("\n- {problem}");
        }
        if problems.len() > 10 {
            text += &format!("\n- …and {} more.", problems.len() - 10);
        }
    }
    text.chars().take(2_000).collect()
}

#[cfg(test)]
mod tests {
    use twilight_model::id::Id;

    use super::*;

    #[test]
    fn makes_settings_that_can_be_saved() {
        let id = 100_000_000_000_000_001;
        let roles = ROLES.iter().map(|role| (role.name, Id::new(id))).collect();
        let channels = LAYOUT.iter().flat_map(|(_, _, channels)| *channels);
        let channels: HashMap<_, _> = channels
            .map(|channel| (channel.name, Id::new(id)))
            .collect();
        let webhook = json!({
            "url": format!("https://discord.com/api/webhooks/{id}/token"),
            "channel_id": id.to_string(),
        });
        let webhooks = WEBHOOK_CHANNELS.map(|name| {
            assert!(channels.contains_key(name));
            (name, webhook.clone())
        });

        let settings = build_settings(&roles, &channels, &webhooks.into(), 3).unwrap();
        // What's saved is checked again, and has to stay the same.
        let saved = serde_json::to_value(&settings).unwrap();
        assert_eq!(Guild::read(saved).unwrap(), settings);

        // Only media evidence has no channel, as in the TypeScript version.
        let destinations = settings.destinations();
        let unset = destinations.iter().filter(|log| log.is_empty());
        assert_eq!(unset.count(), 1);
        assert!(settings.is_command_on("Report Message"));
        assert_eq!(settings.automod.rules.len(), 3);
        let detection = &settings.detection;
        assert!(detection.content_analysis.enabled);
        assert_eq!(detection.flows.len(), 2);
        assert!(RISK_CHECKS.iter().all(|check| detection.hears(*check, 3)));
    }

    #[test]
    fn explains_what_was_kept() {
        let text = describe(Id::new(5), &[]);
        assert!(text.starts_with("<@5> The test server") && text.ends_with("without either."));
        let problems = vec!["Kept @Bots.".to_owned(); 12];
        let text = describe(Id::new(5), &problems);
        assert!(text.chars().count() <= 2_000);
        assert!(text.contains("\n\n**Left as it was:**\n- Kept @Bots.\n"));
    }
}
