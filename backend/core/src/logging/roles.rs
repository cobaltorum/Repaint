//! Logs of roles.

use repaint_config::logging::ServerEvent;

use super::{
    Category,
    changes::{SHORT_LENGTH, Values, change_variables, describe, yes_or_no},
    names,
};
use crate::{
    app::App,
    cache::{Changed, guild::Role},
    handling::Failure,
    ids::{GuildId, RoleId},
    text::shorten,
    variables::object,
};

/// What Discord's own library calls each permission, by its bit. Two of them have an older name
/// too, which logs show as well.
const PERMISSIONS: [(u32, &str); 53] = [
    (0, "CreateInstantInvite"),
    (1, "KickMembers"),
    (2, "BanMembers"),
    (3, "Administrator"),
    (4, "ManageChannels"),
    (5, "ManageGuild"),
    (6, "AddReactions"),
    (7, "ViewAuditLog"),
    (8, "PrioritySpeaker"),
    (9, "Stream"),
    (10, "ViewChannel"),
    (11, "SendMessages"),
    (12, "SendTTSMessages"),
    (13, "ManageMessages"),
    (14, "EmbedLinks"),
    (15, "AttachFiles"),
    (16, "ReadMessageHistory"),
    (17, "MentionEveryone"),
    (18, "UseExternalEmojis"),
    (19, "ViewGuildInsights"),
    (20, "Connect"),
    (21, "Speak"),
    (22, "MuteMembers"),
    (23, "DeafenMembers"),
    (24, "MoveMembers"),
    (25, "UseVAD"),
    (26, "ChangeNickname"),
    (27, "ManageNicknames"),
    (28, "ManageRoles"),
    (29, "ManageWebhooks"),
    (30, "ManageEmojisAndStickers"),
    (30, "ManageGuildExpressions"),
    (31, "UseApplicationCommands"),
    (32, "RequestToSpeak"),
    (33, "ManageEvents"),
    (34, "ManageThreads"),
    (35, "CreatePublicThreads"),
    (36, "CreatePrivateThreads"),
    (37, "UseExternalStickers"),
    (38, "SendMessagesInThreads"),
    (39, "UseEmbeddedActivities"),
    (40, "ModerateMembers"),
    (41, "ViewCreatorMonetizationAnalytics"),
    (42, "UseSoundboard"),
    (43, "CreateGuildExpressions"),
    (44, "CreateEvents"),
    (45, "UseExternalSounds"),
    (46, "SendVoiceMessages"),
    (48, "SetVoiceChannelStatus"),
    (49, "SendPolls"),
    (50, "UseExternalApps"),
    (51, "PinMessages"),
    (52, "BypassSlowmode"),
];

impl App {
    pub async fn log_role(
        &self,
        event: ServerEvent,
        guild_id: GuildId,
        role_id: RoleId,
        changed: &Changed<Role>,
    ) -> Result<(), Failure> {
        let settings = self.settings.guild(guild_id).await?;
        let log = &settings.data.logging.roles;
        if log.destination.webhooks.is_empty()
            || !log.events.contains(&event)
            || names(&log.ignored_roles, role_id)
        {
            return Ok(());
        }

        let is_deleted = event == ServerEvent::Delete;
        let role = if is_deleted {
            &changed.before
        } else {
            &changed.after
        };
        let now = role.as_deref().map(values);
        let name = role.as_ref().map_or("Unknown role", |role| &role.name);
        let mut variables = object!({
            "target_name": name,
            "target_id": role_id,
            "target_mention": format!("<@&{role_id}>"),
        });
        if event == ServerEvent::Update {
            let before = changed.before.as_deref().map(values);
            if before.is_none() || now.is_none() || before == now {
                return Ok(());
            }
            variables.extend(change_variables(before.as_ref(), now.as_ref()));
        } else {
            let text = describe(now.as_ref());
            let side = if is_deleted { "before" } else { "after" };
            let short = shorten(&text, SHORT_LENGTH);
            variables.insert(format!("{side}_short"), short.into());
            variables.insert(side.to_owned(), text.into());
        }
        let event = match event {
            ServerEvent::Create => "role_create",
            ServerEvent::Update => "role_update",
            ServerEvent::Delete => "role_delete",
        };
        self.send_event_log(&settings, Category::Roles, event, variables)
            .await;
        Ok(())
    }
}

pub(super) fn values(role: &Role) -> Values {
    let bits = role.permissions.bits();
    let has = |(bit, _): &&(u32, &str)| bits & (1 << bit) != 0;
    let permissions: Vec<_> = PERMISSIONS
        .iter()
        .filter(has)
        .map(|(_, name)| *name)
        .collect();
    let color = |color: Option<u32>| {
        color.map_or_else(|| "None".to_owned(), |color| format!("#{color:06x}"))
    };
    let colors = &role.colors;
    let icon = role.icon.as_deref().or(role.unicode_emoji.as_deref());
    vec![
        ("Name", role.name.to_string()),
        (
            "Permissions",
            if permissions.is_empty() {
                "None".to_owned()
            } else {
                permissions.join(", ")
            },
        ),
        (
            "Colors",
            format!(
                "primary: {}, secondary: {}, tertiary: {}",
                color(Some(colors.primary)),
                color(colors.secondary),
                color(colors.tertiary)
            ),
        ),
        ("Shown separately", yes_or_no(role.hoist)),
        ("Mentionable", yes_or_no(role.mentionable)),
        ("Icon", icon.unwrap_or("None").to_owned()),
    ]
}
