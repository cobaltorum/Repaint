use std::sync::Arc;

use repaint_text::{length, trim};
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    lib::{
        cache::Member,
        handling::{Command, Failure, Place, Reply},
        names::neutral_nickname,
        settings::GuildSettings,
        utils::shorten,
        variables::{member_variables, object},
    },
};

const MAX_LENGTH: usize = 32;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Action {
    Set,
    Censor,
    Clear,
}

impl Action {
    fn read(name: &str) -> Option<Self> {
        match name {
            "set" => Some(Self::Set),
            "censor" => Some(Self::Censor),
            "clear" => Some(Self::Clear),
            _ => None,
        }
    }
}

pub const NICKNAME: Command = Command {
    name: "nickname",
    description: "Set, censor, or clear a member's nickname.",
    examples: &["set @member New Name", "censor @member", "clear @member"],
    permissions: Some(Permissions::MANAGE_NICKNAMES),
    options: Some(options),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let action = interaction.subcommands.first();
            let Some(action) = action.and_then(|name| Action::read(name)) else {
                return Ok(Reply::none());
            };
            let target = interaction.picked_member("member").cloned();
            let name = interaction.text("nickname");
            change(app, settings, action, target, name, &interaction.member).await
        })
    },
    on_message: Some(|app, message, mut arguments, settings| {
        Box::pin(async move {
            let action = arguments.word().unwrap_or_default().to_lowercase();
            // The message may be for another bot with the same prefix.
            let (Some(action), Some(executor)) = (Action::read(&action), &message.member) else {
                return Ok(Reply::none());
            };
            let target = arguments.member(&app.discord, None).await?;
            let name = arguments.rest();
            change(app, settings, action, target, name.as_deref(), executor).await
        })
    }),
    ..Command::BASE
};

fn options() -> Value {
    let member = json!({
        "name": "member",
        "description": "The member whose nickname changes.",
        "type": 6,
        "required": true,
    });

    json!([
        {
            "name": "set",
            "description": "Set a member's nickname.",
            "type": 1,
            "options": [member, {
                "name": "nickname",
                "description": "The new nickname.",
                "type": 3,
                "required": true,
                "max_length": MAX_LENGTH,
            }],
        },
        {
            "name": "censor",
            "description": "Replace a member's nickname with a neutral one, like User A1B2C3D4.",
            "type": 1,
            "options": [member],
        },
        {
            "name": "clear",
            "description": "Remove a member's nickname.",
            "type": 1,
            "options": [member],
        },
    ])
}

async fn change(
    app: &App,
    settings: &GuildSettings,
    action: Action,
    target: Option<Arc<Member>>,
    name: Option<&str>,
    executor: &Member,
) -> Result<Reply, Failure> {
    let guild_id = settings.id;
    let mut variables = member_variables("executor", &app.cache, guild_id, executor);
    let Some(target) = target else {
        return settings.reply("nickname.target_not_found", variables);
    };

    variables.extend(member_variables("target", &app.cache, guild_id, &target));
    let name = name.map(trim).unwrap_or_default();
    if action == Action::Set {
        if name.is_empty() {
            return settings.reply("nickname.nickname_required", variables);
        }
        if length(name) > MAX_LENGTH {
            return settings.reply("nickname.nickname_too_long", variables);
        }
    }

    let nickname = target.nick.as_deref().filter(|name| !name.is_empty());
    if action == Action::Clear && nickname.is_none() {
        return settings.reply("nickname.no_nickname", variables);
    }
    if target.id() != executor.id() && !app.cache.outranks(guild_id, executor, &target) {
        return settings.reply("nickname.hierarchy", variables);
    }
    if let Some(blocker) = app.nickname_blocker(guild_id, &target).await? {
        return settings.reply(&format!("nickname.{blocker}"), variables);
    }

    let (key, name) = match action {
        Action::Set => ("nickname.set", Some(name.to_owned())),
        Action::Censor => ("nickname.censored", Some(neutral_nickname()?)),
        Action::Clear => ("nickname.cleared", None),
    };
    let moderator = &executor.user.username;
    let id = executor.id();
    let reason = shorten(&format!("Nickname changed by @{moderator} ({id})"), 512);

    let changes = json!({ "nick": name });
    let discord = &app.discord;
    let changed = discord.edit_member(guild_id, target.id(), &changes, Some(&reason));
    if let Err(error) = changed.await {
        let place = Place::member(guild_id, target.id());
        let operation = "Could not change a member's nickname.";
        app.report(&error.into(), operation, place);
        return settings.reply("nickname.failed", variables);
    }

    variables.extend(object!({ "previous_name": target.display_name() }));

    if let Some(name) = name {
        variables.extend(object!({ "nickname": name }));
    }

    settings.reply(key, variables)
}
