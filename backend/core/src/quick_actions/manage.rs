//! Setting up quick actions.

use repaint_config::{MAX_MUTE_DURATION, MIN_MUTE_DURATION, tiers::Limit};
use repaint_responses::Object;
use repaint_text::{format_duration, length, parse_duration};

use super::{QuickAction, QuickMute, QuickPurge, Reaction, may_use, queries};
use crate::{
    app::App,
    cache::member::Member,
    handling::{Failure, Reply},
    infractions::MAX_REASON_LENGTH,
    settings::GuildSettings,
    text::shorten,
    variables::{member_variables, object},
};

/// The most messages that any server lets a quick action delete.
pub const MAX_PURGE: i64 = 500;

/// The most characters of a mute's reason that a list shows.
const SHOWN_REASON: usize = 256;

/// The most characters of a list.
const MAX_LIST: usize = 4_096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Subcommand {
    Add,
    Remove,
    List,
    Clear,
}

impl Subcommand {
    pub fn read(name: &str) -> Option<Self> {
        match name {
            "add" => Some(Self::Add),
            "remove" => Some(Self::Remove),
            "list" => Some(Self::List),
            "clear" => Some(Self::Clear),
            _ => None,
        }
    }
}

/// What was filled in, as it was typed.
#[derive(Debug, Default)]
pub struct Input {
    pub reaction: Option<String>,
    pub duration: Option<String>,
    pub reason: Option<String>,
    pub purge_amount: Option<f64>,
}

impl QuickAction {
    /// What messages about one, and about several, are called.
    fn keys(self) -> (&'static str, &'static str) {
        match self {
            Self::Mute => ("mute", "mutes"),
            Self::Purge => ("purge", "purges"),
        }
    }
}

/// Reads how many messages to delete, or none when that's no number of messages.
fn whole(amount: f64, least: f64) -> Option<i32> {
    let is_whole = amount.fract() == 0.0 && (least..=f64::from(i32::MAX)).contains(&amount);
    is_whole.then_some(amount as i32)
}

impl App {
    /// Sets up, removes or lists a member's own quick actions.
    pub async fn manage_quick_actions(
        &self,
        settings: &GuildSettings,
        member: &Member,
        action: QuickAction,
        subcommand: Subcommand,
        input: Input,
    ) -> Result<Reply, Failure> {
        let (guild_id, user_id) = (settings.id, member.id());
        let own = &settings.data.quick_actions;
        let (is_on, access) = match action {
            QuickAction::Mute => (own.mutes.enabled, &own.mutes.access),
            QuickAction::Purge => (own.purges.enabled, &own.purges.access),
        };
        let (one, several) = action.keys();
        let answer = |start: &str, end: &str, variables: Object| {
            settings.reply(&format!("quick.{start}_{end}"), variables)
        };
        if !is_on {
            return answer(several, "unavailable", Object::new());
        }
        if !may_use(&self.cache, guild_id, member, access) {
            let variables = member_variables("executor", &self.cache, guild_id, member);
            return answer(several, "permission", variables);
        }
        match subcommand {
            Subcommand::List => return self.list_quick_actions(settings, member, action).await,
            Subcommand::Clear => {
                let count = self.remove_quick_actions(settings, member, action, None);
                return match count.await? {
                    0 => answer(several, "empty", Object::new()),
                    count => answer(several, "cleared", object!({ "action_count": count })),
                };
            }
            Subcommand::Add | Subcommand::Remove => {}
        }

        let reaction = input.reaction.as_deref();
        let reaction = reaction.and_then(|text| Reaction::read(&self.cache, guild_id, text));
        let Some(reaction) = reaction else {
            return settings.reply("quick.invalid_emoji", Object::new());
        };
        let mut variables = object!({
            "reaction": reaction.id,
            "reaction_display": reaction.shown,
        });
        if subcommand == Subcommand::Remove {
            let removed = self.remove_quick_actions(settings, member, action, Some(&reaction.id));
            let end = match removed.await? {
                0 => "missing",
                _ => "removed",
            };
            return answer(one, end, variables);
        }

        let presets = self.read_presets(guild_id, user_id).await?;
        let (count, exists) = match action {
            QuickAction::Mute => {
                let mut mutes = presets.mutes.iter();
                let exists = mutes.any(|mute| mute.reaction == reaction.id);
                (presets.mutes.len(), exists)
            }
            QuickAction::Purge => {
                let mut purges = presets.purges.iter();
                let exists = purges.any(|purge| purge.reaction == reaction.id);
                (presets.purges.len(), exists)
            }
        };
        if exists {
            return answer(one, "exists", variables);
        }
        let most = settings.clamp(Limit::QuickActionsPerMember, own.max_actions_per_user);
        if count as i64 >= most {
            let name = match action {
                QuickAction::Mute => "quick mutes",
                QuickAction::Purge => "quick purges",
            };
            let variables = object!({ "action_name": name, "maximum_actions": most });
            return settings.reply("quick.action_limit", variables);
        }

        match action {
            QuickAction::Mute => {
                let duration = input.duration.as_deref().and_then(parse_duration);
                let allowed = MIN_MUTE_DURATION as f64..=MAX_MUTE_DURATION as f64;
                let Some(duration) = duration.filter(|length| allowed.contains(length)) else {
                    return answer(one, "invalid_duration", Object::new());
                };
                let amount = whole(input.purge_amount.unwrap_or_default(), 0.0);
                let Some(purge_amount) = amount else {
                    return settings.reply("quick.purge_amount_invalid", Object::new());
                };
                let most = own.mutes.purge_limit;
                if i64::from(purge_amount) > most {
                    return answer(one, "purge_limit", object!({ "maximum_purge": most }));
                }
                let reason = input.reason.filter(|reason| !reason.is_empty());
                let Some(reason) = reason.filter(|reason| length(reason) <= MAX_REASON_LENGTH)
                else {
                    return answer(one, "reason_length", Object::new());
                };
                let new = QuickMute {
                    reaction: reaction.id,
                    duration_ms: duration as i64,
                    reason,
                    purge_amount,
                };
                let mut connection = self.database.get().await?;
                queries::add_mute(&mut connection, guild_id, user_id, &new).await?;
                variables.extend(object!({
                    "duration_ms": new.duration_ms,
                    "duration": format_duration(duration),
                    "reason": new.reason,
                    "purge_amount": purge_amount,
                }));
            }
            QuickAction::Purge => {
                let amount = input.purge_amount.and_then(|amount| whole(amount, 1.0));
                let Some(purge_amount) = amount else {
                    return settings.reply("quick.purge_amount_invalid", Object::new());
                };
                let most = own.purges.maximum;
                if i64::from(purge_amount) > most {
                    return answer(one, "limit", object!({ "maximum_purge": most }));
                }
                let new = QuickPurge {
                    reaction: reaction.id,
                    purge_amount,
                };
                let mut connection = self.database.get().await?;
                queries::add_purge(&mut connection, guild_id, user_id, &new).await?;
                variables.extend(object!({ "purge_amount": purge_amount }));
            }
        }
        self.forget_presets(guild_id, user_id);
        answer(one, "added", variables)
    }

    /// Removes one of a member's quick actions, or all of a kind, and gets how many there were.
    async fn remove_quick_actions(
        &self,
        settings: &GuildSettings,
        member: &Member,
        action: QuickAction,
        reaction: Option<&str>,
    ) -> Result<usize, Failure> {
        let (guild_id, user_id) = (settings.id, member.id());
        let mut connection = self.database.get().await?;
        let connection = &mut connection;
        let removed = match action {
            QuickAction::Mute => {
                queries::remove_mutes(connection, guild_id, user_id, reaction).await?
            }
            QuickAction::Purge => {
                queries::remove_purges(connection, guild_id, user_id, reaction).await?
            }
        };
        self.forget_presets(guild_id, user_id);
        Ok(removed)
    }

    async fn list_quick_actions(
        &self,
        settings: &GuildSettings,
        member: &Member,
        action: QuickAction,
    ) -> Result<Reply, Failure> {
        let presets = self.read_presets(settings.id, member.id()).await?;
        let show = |id: &str| Reaction::show(&self.cache, settings.id, id);
        let (lines, space): (Vec<_>, _) = match action {
            QuickAction::Mute => {
                let lines = presets.mutes.iter().map(|mute| {
                    let purge = match mute.purge_amount {
                        1.. => format!(" · purge {}", mute.purge_amount),
                        _ => String::new(),
                    };
                    let reason = shorten(&mute.reason.replace('`', "'"), SHOWN_REASON);
                    let duration = format_duration(mute.duration_ms as f64);
                    let reaction = show(&mute.reaction);
                    format!("{reaction} → **{duration}**{purge}\n└ {reason}")
                });
                (lines.collect(), "\n\n")
            }
            QuickAction::Purge => {
                let lines = presets.purges.iter().map(|purge| {
                    let reaction = show(&purge.reaction);
                    format!("{reaction} → **{} messages**", purge.purge_amount)
                });
                (lines.collect(), "\n")
            }
        };
        let (_, several) = action.keys();
        if lines.is_empty() {
            return settings.reply(&format!("quick.{several}_empty"), Object::new());
        }
        let variables = object!({
            "action_count": lines.len(),
            "actions": shorten(&lines.join(space), MAX_LIST),
        });
        settings.reply(&format!("quick.{several}_list"), variables)
    }
}
