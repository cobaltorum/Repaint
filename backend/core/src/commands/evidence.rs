use std::sync::Arc;

use repaint_database::parse_record_id;
use serde_json::{Value, json};
use twilight_model::guild::Permissions;

use crate::{
    app::App,
    arguments::Arguments,
    lib::{
        cache::Member,
        handling::{Command, Failure, IncomingMessage, Interaction, Reply},
        infractions::{
            EvidenceFiles, FILES_FLAG, MessageEvidence, NO_FILES_FLAG, evidence_option,
            evidence_variables, file_option, infraction_variables, record_id_option,
        },
        settings::GuildSettings,
        variables::{member_variables, object},
    },
};

const FILES: [&str; 5] = ["file", "file2", "file3", "file4", "file5"];

pub const EVIDENCE: Command = Command {
    name: "evidence",
    description: "Add evidence to an infraction, or delete evidence.",
    category: "Moderation",
    examples: &[
        "https://discord.com/channels/1/2/3",
        "123456789012345678 https://discord.com/channels/1/2/3",
        "add 123456789012345678 https://example.com/a.png Spammed in general",
        "123456789012345678 --files",
        "delete 223456789012345678 323456789012345678",
    ],
    permissions: Some(Permissions::MODERATE_MEMBERS),
    options: Some(options),
    flags: &[FILES_FLAG, NO_FILES_FLAG],
    on_interaction: |app, interaction, settings| {
        Box::pin(on_interaction(app, interaction, settings))
    },
    on_message: Some(|app, message, arguments, settings| {
        Box::pin(on_message(app, message, arguments, settings))
    }),
    ..Command::BASE
};

fn options() -> Value {
    let mut add = vec![
        evidence_option(),
        record_id_option(
            "infraction",
            "The infraction's ID. Defaults to your last infraction.",
            false,
        ),
    ];

    add.extend(FILES.map(|name| {
        let mut option = file_option();
        option["name"] = name.into();
        option
    }));
    json!([
        {
            "name": "add",
            "description": "Add links, text or files to an infraction.",
            "type": 1,
            "options": add,
        },
        {
            "name": "delete",
            "description": "Delete evidence by its ID, shown when inspecting an infraction.",
            "type": 1,
            "options": [{
                "name": "ids",
                "description": "The evidence IDs, separated by spaces.",
                "type": 3,
                "required": true,
                "max_length": 1_000,
            }],
        },
    ])
}

async fn on_interaction(
    app: &Arc<App>,
    interaction: &Interaction,
    settings: &Arc<GuildSettings>,
) -> Result<Reply, Failure> {
    let executor = &interaction.member;
    let words = |name| {
        let text = interaction.text(name).unwrap_or_default();
        text.split_whitespace().map(str::to_owned).collect()
    };
    if interaction.subcommands == ["delete"] {
        return delete(app, settings, words("ids"), executor).await;
    }

    let new = NewEvidence {
        id: interaction.record_id("infraction"),
        words: words("evidence"),
        files: EvidenceFiles::picked(FILES.map(|name| interaction.picked_file(name))),
        message: None,
    };

    add(app, settings, new, executor).await
}

async fn on_message(
    app: &Arc<App>,
    message: &IncomingMessage,
    mut arguments: Arguments,
    settings: &Arc<GuildSettings>,
) -> Result<Reply, Failure> {
    let Some(executor) = &message.member else {
        return Ok(Reply::none());
    };

    let mode = arguments.parsed(|word| {
        let word = word.to_lowercase();
        matches!(&*word, "add" | "delete" | "remove").then_some(word)
    });
    let mut words = Vec::new();
    while let Some(word) = arguments.word() {
        words.push(word);
    }

    if mode.is_some_and(|mode| mode != "add") {
        return delete(app, settings, words, executor).await;
    }

    // A leading number is always the infraction's ID. When no evidence follows, the reply names
    // it.
    let id = words.first().and_then(|word| parse_record_id(word));
    if id.is_some() {
        words.remove(0);
    }

    let new = NewEvidence {
        id,
        words,
        files: EvidenceFiles::typed(message, &arguments, true).deliberate(),
        message: None,
    };

    add(app, settings, new, executor).await
}

/// Evidence for an infraction.
#[derive(Default)]
pub struct NewEvidence {
    /// The infraction, or none for the moderator's last one.
    pub id: Option<i32>,
    pub words: Vec<String>,
    pub files: EvidenceFiles,
    /// A message to make a transcript of.
    pub message: Option<MessageEvidence>,
}

pub async fn add(
    app: &Arc<App>,
    settings: &Arc<GuildSettings>,
    new: NewEvidence,
    executor: &Arc<Member>,
) -> Result<Reply, Failure> {
    let mut variables = member_variables("executor", &app.cache, settings.id, executor);
    variables.extend(object!({ "infraction_id": new.id }));
    let words = new.words.iter().map(String::as_str);
    let given = match settings.read_evidence(app, executor, words, new.files)? {
        Ok(given) => given,
        Err(refusal) => return Ok(refusal),
    };
    if given.items.is_empty() && given.media.is_none() && new.message.is_none() {
        return settings.reply("evidence.items_required", variables);
    }

    let infraction = app.infraction_or_latest(settings.id, new.id, executor.id());
    let Some(infraction) = infraction.await? else {
        let key = match new.id {
            Some(_) => "evidence.not_found",
            None => "evidence.id_required",
        };
        return settings.reply(key, variables);
    };

    let mut files = Vec::new();
    let mut failure = None;
    if let Some(media) = given.media {
        let upload = media.start(app, settings, executor);
        let saved = upload.finish(infraction.clone()).await;
        failure = saved.explain(settings, app, executor, infraction.id)?;
        files = saved.stored;
    }

    let mut items = given.items;
    if let Some(message) = new.message {
        items.push(message.save(app, settings).await);
    }

    let added = app
        .add_evidence(settings, &infraction, executor, &items, files)
        .await?;
    if added.is_empty()
        && let Some(failure) = failure
    {
        return Ok(failure);
    }

    let (people, evidence) = tokio::join!(
        app.people_of(&infraction),
        app.evidence_of(settings.id, infraction.id)
    );
    let ((target, _), evidence) = (people?, evidence?);
    variables.extend(app.describe("target", settings.id, &target));
    variables.extend(infraction_variables(&infraction));
    variables.extend(evidence_variables("infraction_evidence", &evidence, 1));

    let first = evidence.len().saturating_sub(added.len()) + 1;
    variables.extend(evidence_variables("evidence_added", &added, first));
    let mut reply = settings.reply("evidence.added", variables)?;
    if let Some(failure) = failure {
        reply.follow_up = Some(Box::pin(std::future::ready(Ok(failure.message))));
    }

    Ok(reply)
}

async fn delete(
    app: &Arc<App>,
    settings: &Arc<GuildSettings>,
    ids: Vec<String>,
    executor: &Arc<Member>,
) -> Result<Reply, Failure> {
    let mut variables = member_variables("executor", &app.cache, settings.id, executor);
    if !app.can_manage_evidence(settings, executor) {
        return settings.reply("evidence.delete_forbidden", variables);
    }

    let ids: Vec<_> = ids.iter().filter_map(|id| parse_record_id(id)).collect();
    if ids.is_empty() {
        return settings.reply("evidence.ids_required", variables);
    }

    let deleted = app.delete_evidence(settings, &ids, Some(executor)).await?;
    if deleted.is_empty() {
        return settings.reply("evidence.delete_not_found", variables);
    }

    variables.extend(object!({ "evidence_deleted_count": deleted.len() }));

    settings.reply("evidence.deleted", variables)
}

pub const ADD_EVIDENCE: Command = Command {
    name: "Add as Evidence",
    description: "Add a transcript of a message to your latest infraction as evidence.",
    category: "Moderation",
    permissions: Some(Permissions::MODERATE_MEMBERS),
    on_interaction: |app, interaction, settings| {
        Box::pin(async move {
            let Some(message) = interaction.target_message() else {
                return Ok(Reply::none());
            };

            let new = NewEvidence {
                files: EvidenceFiles::of_message(Some(message)),
                message: Some(MessageEvidence {
                    message: Some(message.clone()),
                    id: message.id,
                    author_id: message.author.id,
                    channel_id: message.channel_id,
                }),
                ..NewEvidence::default()
            };

            add(app, settings, new, &interaction.member).await
        })
    },
    ..Command::BASE
};
