use crate::{
    app::App,
    handling::{Component, CustomId, Failure, Interaction, Reply},
    ids::UserId,
    reports::{SEARCH_BUTTONS, refuse_when_off},
    settings::GuildSettings,
    variables::member_variables,
};

pub const REPORT_SEARCH: Component = Component {
    id: CustomId::StartsWith(SEARCH_BUTTONS),
    run: |app, interaction, settings| Box::pin(turn(app, interaction, settings)),
};

async fn turn(
    app: &App,
    interaction: &Interaction,
    settings: &GuildSettings,
) -> Result<Reply, Failure> {
    if let Some(refusal) = refuse_when_off(settings, interaction.user())? {
        return Ok(refusal);
    }
    let read = read(&interaction.custom_id);
    let read = read.ok_or_else(|| Failure::Other("the button can't be read".to_owned()));
    let (viewer_id, author_id, page) = read?;
    let viewer = &interaction.member;
    if viewer.id() != viewer_id {
        let variables = member_variables("reviewer", &app.cache, settings.id, viewer);
        return settings.reply("message_report.pagination_denied", variables);
    }
    app.discord.defer_update(interaction).await?;
    app.search_reports(settings, viewer, author_id, page).await
}

/// Reads who searched, whose messages it's about, and the page the button leads to. The messages
/// with these buttons belong to the server, so they're written in words.
fn read(custom_id: &str) -> Option<(UserId, Option<UserId>, i64)> {
    let parts: Vec<_> = custom_id.strip_prefix(SEARCH_BUTTONS)?.split(':').collect();
    let [direction, viewer, author, page] = *parts else {
        return None;
    };
    let page: i64 = page.parse().ok()?;
    let page = match direction {
        "first" => 1,
        "previous" => page.saturating_sub(1),
        "next" => page.saturating_add(1),
        "last" => i64::MAX,
        _ => return None,
    };
    let author_id = match author {
        "" => None,
        author => Some(author.parse().ok()?),
    };
    Some((viewer.parse().ok()?, author_id, page))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_where_a_button_leads() {
        let id = "123456789012345678";
        let user = id.parse::<UserId>().unwrap();
        let read = |rest: String| read(&format!("{SEARCH_BUTTONS}{rest}"));
        assert_eq!(read(format!("next:{id}::2")), Some((user, None, 3)));
        assert_eq!(
            read(format!("first:{id}:{id}:4")),
            Some((user, Some(user), 1))
        );
        assert_eq!(read(format!("up:{id}::2")), None);
    }
}
