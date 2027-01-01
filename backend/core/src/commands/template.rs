use std::{cmp::Reverse, collections::HashMap, sync::Arc};

use repaint_config::{Guild, Issue, Settings as _, commands::BUILT_IN_COMMANDS};
use repaint_responses::{Object, Rendered};
use repaint_service::error;
use serde::Deserialize;
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    lib::{
        handling::{
            Asker, Command, Component, Failure, IncomingMessage, Interaction, Reply, confirm_row,
        },
        utils::{ChannelId, GuildId, RoleId, UserId},
        variables::object,
    },
};

pub const TEMPLATE: Command = Command {
    name: "template",
    description: "Wipe a server you own and rebuild it as a large game community, with all of Repaint set up for it.",
    on_message: Some(|app, message, _, _| Box::pin(ask(app, message))),
    ..Command::BASE
};

pub const TEMPLATE_BUTTON: Component = Component {
    id: "template:",
    run: |app, interaction, _| Box::pin(answer(app, interaction)),
};

const OWNER_ONLY: &str =
    "Only this server's owner can run the template, so it can never wipe a server by mistake.";

/// Why things change, for the server's audit log.
const REASON: Option<&str> = Some("Test server template applied by a Repaint developer.");

/// What's built: the roles, the channels, and settings that refer to them by name.
const TEMPLATE_FILE: &str = include_str!("template.yml");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    /// Highest first.
    roles: Vec<RolePlan>,
    categories: Vec<CategoryPlan>,
    settings: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RolePlan {
    name: String,
    #[serde(default)]
    color: u32,
    /// Whether its members are listed apart.
    #[serde(default)]
    hoist: bool,
    /// By Discord's names for them.
    #[serde(default)]
    permissions: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CategoryPlan {
    name: String,
    /// The roles that see it. With none, everyone but Quarantined does.
    #[serde(default)]
    viewers: Vec<String>,
    channels: Vec<ChannelPlan>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChannelPlan {
    name: String,
    topic: Option<String>,
    /// The roles that see it, when they aren't its category's.
    viewers: Option<Vec<String>>,
    /// The only roles that can write in it, when not everyone can.
    #[serde(default)]
    writers: Vec<String>,
    /// In seconds.
    #[serde(default)]
    slowmode: u16,
    #[serde(default)]
    nsfw: bool,
    #[serde(default)]
    voice: bool,
    /// Whether settings post to it through a webhook, which they share.
    #[serde(default)]
    webhook: bool,
}

/// The role that only sees the categories it's listed for.
const QUARANTINED: &str = "Quarantined";

/// Where the new server is explained.
const START_HERE: &str = "start-here";

fn read_plan() -> Result<Plan, Failure> {
    serde_saphyr::from_str(TEMPLATE_FILE)
        .map_err(|error| Failure::Other(format!("its file can't be read: {error}")))
}

impl RolePlan {
    fn permissions(&self) -> Result<Permissions, Failure> {
        let names = self.permissions.iter();
        names
            .map(|name| {
                Permissions::from_name(name)
                    .ok_or_else(|| Failure::Other(format!("\"{name}\" isn't a permission")))
            })
            .collect()
    }
}

/// What was created, by the names the plan uses.
#[derive(Default)]
struct Created {
    roles: HashMap<String, RoleId>,
    /// Categories too.
    channels: HashMap<String, ChannelId>,
    webhooks: HashMap<String, Value>,
}

impl Created {
    fn role(&self, name: &str) -> Result<RoleId, Failure> {
        let id = self.roles.get(name).copied();
        id.ok_or_else(|| Failure::Other(format!("it has no role \"{name}\"")))
    }

    /// Who can see a channel and write in it.
    fn overwrites(
        &self,
        guild_id: GuildId,
        viewers: &[String],
        writers: &[String],
    ) -> Result<Value, Failure> {
        let view = Permissions::VIEW_CHANNEL;
        let write = Permissions::SEND_MESSAGES
            | Permissions::SEND_MESSAGES_IN_THREADS
            | Permissions::CREATE_PUBLIC_THREADS
            | Permissions::CREATE_PRIVATE_THREADS;

        // Everyone's role has the server's ID.
        let everyone = guild_id.cast();
        let none = Permissions::empty();
        let mut everyone_denied = none;
        let mut roles: Vec<(RoleId, Permissions, Permissions)> = Vec::new();

        if viewers.is_empty() {
            roles.push((self.role(QUARANTINED)?, none, view));
        } else {
            everyone_denied |= view;
            for name in viewers {
                roles.push((self.role(name)?, view, none));
            }
        }

        if !writers.is_empty() {
            everyone_denied |= write;
            for name in writers {
                let id = self.role(name)?;
                match roles.iter_mut().find(|(role, ..)| *role == id) {
                    Some((_, allowed, _)) => *allowed |= write,
                    None => roles.push((id, write, none)),
                }
            }
        }

        roles.push((everyone, none, everyone_denied));

        let overwrites = roles.into_iter().map(|(id, allowed, denied)| {
            json!({
                "id": id, "type": 0,
                "allow": allowed.bits().to_string(), "deny": denied.bits().to_string(),
            })
        });

        Ok(overwrites.collect())
    }

    /// Puts what was created in place of the names in the settings.
    fn fill(&self, value: &mut Value) -> Result<(), Failure> {
        match value {
            Value::Array(items) => items.iter_mut().try_for_each(|item| self.fill(item)),
            Value::Object(fields) => fields.values_mut().try_for_each(|field| self.fill(field)),
            Value::String(text) => {
                let webhook = text.strip_prefix("{webhook:");
                if let Some(name) = webhook.and_then(|rest| rest.strip_suffix('}')) {
                    let webhook = self.webhooks.get(name).cloned();
                    *value =
                        webhook.ok_or_else(|| Failure::Other(format!("#{name} has no webhook")))?;
                    return Ok(());
                }

                *text = self.fill_text(text)?;

                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn fill_text(&self, text: &str) -> Result<String, Failure> {
        let mut filled = String::with_capacity(text.len());
        let mut rest = text;
        while let Some(start) = [rest.find("{#"), rest.find("{@")]
            .into_iter()
            .flatten()
            .min()
        {
            // `{{#if` is part of a message.
            if rest[..start].ends_with('{') {
                filled.push_str(&rest[..start + 2]);
                rest = &rest[start + 2..];
                continue;
            }

            let (before, name) = rest.split_at(start);
            let (name, after) = name[2..]
                .split_once('}')
                .ok_or_else(|| Failure::Other(format!("a name isn't closed in \"{text}\"")))?;
            filled.push_str(before);

            if rest[start..].starts_with("{@") {
                filled.push_str(&self.role(name)?.to_string());
            } else {
                let id = self
                    .channels
                    .get(name)
                    .ok_or_else(|| Failure::Other(format!("it has no #{name}")))?;
                filled.push_str(&id.to_string());
            }

            rest = after;
        }

        filled.push_str(rest);

        Ok(filled)
    }
}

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
    let confirm = format!("template:confirm:{}", message.id);
    let cancel = format!("template:cancel:{}", message.id);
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
    let guild_id = interaction.guild_id;
    let user_id = interaction.member.id();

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
    // Read first, so a mistake in it can't leave an empty server.
    let plan = read_plan()?;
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

    let mut created = Created::default();

    // A new role goes just above @everyone, so the lowest is created first.
    for role in plan.roles.iter().rev() {
        let body = json!({
            "name": role.name, "color": role.color, "hoist": role.hoist,
            "permissions": role.permissions()?.bits().to_string(),
        });
        let id = discord.create_role(guild_id, &body, REASON).await?.id;
        created.roles.insert(role.name.clone(), id);
    }

    create_channels(app, guild_id, &plan.categories, &mut created).await?;

    let settings = build_settings(plan.settings, &created)?;
    app.settings.replace_guild(guild_id, &settings).await?;

    let body = object!({
        "content": describe(developer_id, &created, &problems)?,
        "allowed_mentions": { "users": [developer_id] },
    });
    discord
        .create_message(created.channels[START_HERE], &body, &[])
        .await?;

    Ok(())
}

async fn create_channels(
    app: &App,
    guild_id: GuildId,
    categories: &[CategoryPlan],
    created: &mut Created,
) -> Result<(), Failure> {
    let discord = &app.discord;
    let avatar = app.own_avatar().await;
    for category in categories {
        let body = json!({
            "name": category.name, "type": 4,
            "permission_overwrites": created.overwrites(guild_id, &category.viewers, &[])?,
        });
        let category_id = discord.create_channel(guild_id, &body, REASON).await?.id;
        created.channels.insert(category.name.clone(), category_id);

        for channel in &category.channels {
            let viewers = channel.viewers.as_ref().unwrap_or(&category.viewers);
            let mut body = json!({
                "name": channel.name, "type": if channel.voice { 2 } else { 0 },
                "parent_id": category_id, "nsfw": channel.nsfw,
                "permission_overwrites": created.overwrites(guild_id, viewers, &channel.writers)?,
            });
            if !channel.voice {
                body["topic"] = json!(channel.topic);
                body["rate_limit_per_user"] = channel.slowmode.into();
            }

            let id = discord.create_channel(guild_id, &body, REASON).await?.id;
            created.channels.insert(channel.name.clone(), id);

            if channel.webhook {
                let mut body = json!({ "name": "Repaint" });
                if let Some(avatar) = &avatar {
                    body["avatar"] = avatar.as_str().into();
                }
                let url = discord.create_webhook(id, &body, REASON).await?;
                let webhook = json!({ "url": url, "channel_id": id });
                created.webhooks.insert(channel.name.clone(), webhook);
            }
        }
    }

    Ok(())
}

/// Makes the settings, pointed at what was created. Whatever they leave out keeps its default.
fn build_settings(mut data: Value, created: &Created) -> Result<Guild, Failure> {
    created.fill(&mut data)?;

    for command in BUILT_IN_COMMANDS
        .iter()
        .filter(|command| command.is_off_by_default)
    {
        data["commands"]["overrides"][command.name] = json!({ "enabled": true });
    }

    let wrong = |issues: Vec<Issue>| {
        let messages: Vec<_> = issues.into_iter().map(|issue| issue.message).collect();
        Failure::Other(format!("its settings are wrong: {}", messages.join(" ")))
    };
    let settings = Guild::read(data).map_err(wrong)?;
    let problems = settings.dictionary_problems();

    if problems.is_empty() {
        Ok(settings)
    } else {
        Err(wrong(problems))
    }
}

/// Explains the new server to whoever asked for it.
fn describe(
    developer_id: UserId,
    created: &Created,
    problems: &[String],
) -> Result<String, Failure> {
    let text = created.fill_text(
        "The server is ready. It's set up like the community of a large game, with everything in Repaint on.
**Use a second account to test.** AutoMod and AI Auto Moderation skip staff and administrators. Accounts younger than 3 days, or whose name starts with \"blockme\", get <@&{@Quarantined}> and only see <#{#verify-help}> until `/release`.

**Try in <#{#general}>**
- Repaint answers: \"when is the next update\", \"servers down\", \"lost my account\", \"need teammates\", \"how do i appeal\", \"found a bug\"
- AutoMod acts: swears (also \"f.u.c.k\"), \"free nitro\", \"selling my account\", \"aimbot\", server invites, unknown links, 6 quick messages, 6 mentions, capitals
- AI finds: \"dolphins are stupid\", a rule that's only for testing

**Commands:** `/rule`, `/faq`, `/tip`, `/lfg`, `/pings`, `/rep`, `/top-rep`, `/suggest`, `/bug`, `/appeal`, `/apply`. For staff: `/review`, `/toxic`, `/hacked`, `/quarantine`, `/release`, `/staff-vote`, `/announce`

**Staff roles:** <@&{@Community Manager}> and <@&{@Senior Moderator}> review ban requests and appeals, <@&{@Moderator}> reviews reports and AI cases, and <@&{@Trial Moderator}> requests bans instead of giving them. Urgent things are posted in <#{#mod-alerts}>.",
    )?;

    let mut text = format!("<@{developer_id}> {text}");

    if !problems.is_empty() {
        text += "\n\n**Left as it was:**";
        for problem in problems.iter().take(10) {
            text += &format!("\n- {problem}");
        }
        if problems.len() > 10 {
            text += &format!("\n- …and {} more.", problems.len() - 10);
        }
    }

    Ok(text.chars().take(2_000).collect())
}

#[cfg(test)]
mod tests {
    use repaint_automod::{AutomodEngine, AutomodMessageInput};
    use repaint_config::{
        detection::RiskCheck,
        tiers::{Limit, ServerLimits, Tier},
    };
    use twilight_model::id::Id;

    use super::*;
    use crate::lib::{automod::fill, settings::Messages};

    /// Every role and channel, each with an ID of its own.
    fn created(plan: &Plan) -> Created {
        let mut next = 100_000_000_000_000_000;
        let mut id = || {
            next += 1;
            next
        };
        let mut created = Created::default();
        for role in &plan.roles {
            created.roles.insert(role.name.clone(), Id::new(id()));
        }

        for category in &plan.categories {
            created
                .channels
                .insert(category.name.clone(), Id::new(id()));
            for channel in &category.channels {
                let id = id();
                created.channels.insert(channel.name.clone(), Id::new(id));
                if channel.webhook {
                    let url = format!("https://discord.com/api/webhooks/{id}/token");
                    let webhook = json!({ "url": url, "channel_id": id.to_string() });
                    created.webhooks.insert(channel.name.clone(), webhook);
                }
            }
        }

        created
    }

    #[test]
    fn makes_settings_that_fit_the_free_plan() {
        let plan = read_plan().unwrap();
        let created = created(&plan);
        let settings = build_settings(plan.settings, &created).unwrap();

        // What's saved is checked again, and has to stay the same.
        let saved = serde_json::to_value(&settings).unwrap();
        assert_eq!(Guild::read(saved).unwrap(), settings);
        Messages::compile(&settings, &ServerLimits::new(Tier::Swatch, [])).unwrap();

        let automod = &settings.automod;
        let detection = &settings.detection;
        let signals = &detection.content_analysis.custom_signals;
        for (limit, count) in [
            (Limit::AutomodRules, automod.rules.len()),
            (Limit::AutomodNameRules, automod.name_rules.len()),
            (Limit::AutomodMessages, automod.messages.len()),
            (Limit::CustomCommands, settings.commands.custom.len()),
            (Limit::CustomCommandTables, settings.commands.tables.len()),
            (Limit::CustomSignals, signals.len()),
            (Limit::DetectionFlows, detection.flows.len()),
        ] {
            assert!(count as i64 <= limit.on(Tier::Swatch), "{limit:?}: {count}");
        }

        // Only media evidence has no channel, since turning it on takes accepting a warning.
        let destinations = settings.destinations();
        let unset = destinations.iter().filter(|log| log.is_empty());
        assert_eq!(unset.count(), 1);
        assert!(settings.is_command_on("Report Message"));
        assert!(detection.has_content_flow(5));
        assert!(
            RiskCheck::ALL
                .iter()
                .all(|check| detection.hears(*check, 5))
        );
    }

    #[test]
    fn plans_channels_discord_accepts() {
        let plan = read_plan().unwrap();
        let created = created(&plan);

        for role in &plan.roles {
            role.permissions().unwrap();
        }

        let channels = plan.categories.iter().flat_map(|category| {
            let channels = category.channels.iter();
            channels.map(move |channel| (category, channel))
        });
        let mut names = std::collections::HashSet::new();
        for (category, channel) in channels {
            assert!(
                names.insert(&channel.name),
                "{} is used twice",
                channel.name
            );
            let viewers = channel.viewers.as_ref().unwrap_or(&category.viewers);
            created
                .overwrites(Id::new(1), viewers, &channel.writers)
                .unwrap();
        }

        assert!(created.channels.contains_key(START_HERE));

        // Everyone can read announcements, and only some can write there.
        let writers = ["Developer".to_owned()];
        let overwrites = created.overwrites(Id::new(1), &[], &writers).unwrap();
        let everyone = overwrites.as_array().unwrap().last().unwrap();
        let denied: u64 = everyone["deny"].as_str().unwrap().parse().unwrap();
        let denied = Permissions::from_bits_retain(denied);
        assert!(denied.contains(Permissions::SEND_MESSAGES));
        assert!(!denied.contains(Permissions::VIEW_CHANNEL));
    }

    #[test]
    fn fills_in_names() {
        let created = created(&read_plan().unwrap());
        let general = created.channels["general"];
        let text = created.fill_text("{{#if a}}<#{#general}>{{/if}} ${a}");
        assert_eq!(
            text.unwrap(),
            format!("{{{{#if a}}}}<#{general}>{{{{/if}}}} ${{a}}")
        );
        assert!(created.fill_text("{#nowhere}").is_err());
    }

    #[test]
    fn acts_on_what_players_write() {
        let plan = read_plan().unwrap();
        let created = created(&plan);
        let settings = build_settings(plan.settings, &created).unwrap();
        let mut rules = serde_json::to_value(&settings.automod.rules).unwrap();
        for rule in rules.as_array_mut().unwrap() {
            for trigger in rule["triggers"].as_array_mut().unwrap() {
                assert!(fill(trigger, &settings.dictionaries), "{trigger}");
            }
        }

        let config = json!({ "enabled": true, "rules": rules }).to_string();
        let mut engine = AutomodEngine::new(config).unwrap();

        let mut author = 200_000_000_000_000_000_u64;
        let mut check = |channel: &str, category: &str, content: &str| {
            // Someone else each time, so nothing counts as spam.
            author += 1;
            let found = engine.inspect(AutomodMessageInput {
                content: content.to_owned(),
                author_id: author.to_string(),
                guild_id: "1".to_owned(),
                channel_id: created.channels[channel].to_string(),
                parent_channel_id: Some(created.channels[category].to_string()),
                role_ids: Vec::new(),
                administrator: false,
                author_bot: false,
                webhook: false,
                mention_count: 0,
                role_mention_count: 0,
                mention_everyone: false,
                attachment_count: 0,
                embed_count: 0,
                timestamp: author as f64,
                is_edit: false,
            });

            assert!(found.limited_rule_indexes.is_empty());
            let found = found.matches.first();

            found.map(|found| settings.automod.rules[found.rule_index as usize].id.clone())
        };

        for (content, rule) in [
            ("when is the next update??", "answer-update"),
            ("bro are servers down", "answer-outage"),
            ("I can't log in", "answer-outage"),
            ("i lost my account help", "answer-account"),
            ("need teammates for ranked", "answer-group"),
            ("how do I appeal this", "answer-appeal"),
            ("I think I found a bug", "answer-bug"),
            ("i want to die", "crisis"),
            ("just kys", "death-wishes"),
            ("k.y.s", "death-wishes"),
            ("what the fuck", "swears"),
            ("f.u.c.k this", "swears"),
            ("FREE NITRO here", "scams"),
            ("https://dlscord-gifts.com/claim", "phishing"),
            ("https://discord-nitro.gift/abc", "phishing"),
            ("https://steamcommunlty.com/tradeoffer", "phishing"),
            ("discord.gg/abcdef", "invites"),
            ("https://bit.ly/3abc", "blocked-sites"),
            ("look https://example.com/a", "unknown-links"),
            ("selling my account, dm", "account-trading"),
            ("get this aimbot", "cheats"),
            ("my password is hunter22", "credentials"),
            ("mail me at someone@gmail.com", "personal-details"),
            ("@everyone join", "everyone-pings"),
            ("# LOOK AT ME", "formatting"),
            ("WHY IS EVERYONE SO BAD TODAY", "formatting"),
            (&"🔥".repeat(25), "formatting"),
        ] {
            let found = check("general", "Community", content);
            assert_eq!(found.as_deref(), Some(rule), "{content}");
        }

        for content in [
            "gg well played, that class was so fun",
            "https://www.youtube.com/watch?v=abc",
            "https://discord.com/channels/1/2/3",
            "https://steamcommunity.com/id/someone",
            "I'll kill you next round lol",
            "my rank is 1234567 and I have 20000 points",
            "1. first\n2. second\n3. third",
            "🔥🔥🔥 nice clip",
        ] {
            assert_eq!(check("general", "Community", content), None, "{content}");
        }

        // Where a rule doesn't apply.
        let invite = "join our club discord.gg/abcdef";
        assert_eq!(check("club-recruitment", "Looking for Group", invite), None);
        assert_eq!(check("lfg-europe", "Looking for Group", "need a duo"), None);
        let found = check("clips", "Community", "nice one");
        assert_eq!(found.as_deref(), Some("clips-only"));
        assert_eq!(check("staff-chat", "Staff", "what the fuck"), None);
    }

    #[test]
    fn explains_what_was_kept() {
        let created = created(&read_plan().unwrap());
        let text = describe(Id::new(5), &created, &[]).unwrap();
        assert!(text.starts_with("<@5> The server is ready."));
        // Nothing was cut off.
        assert!(text.chars().count() < 2_000 && text.ends_with(">."));
        let problems = vec!["Kept @Bots.".to_owned(); 12];
        let text = describe(Id::new(5), &created, &problems).unwrap();
        assert!(text.chars().count() <= 2_000);
    }
}
