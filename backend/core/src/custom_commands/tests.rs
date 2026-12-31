//! Commands from what members type and press to what they do.

use diesel::{ExpressionMethods, QueryDsl};
use diesel_async::RunQueryDsl;
use jiff::Timestamp;
use repaint_database::tables::{
    CustomCommandRunStatus as Status, custom_command_run, custom_command_session,
};
use serde_json::{Value, json};

use super::continue_sessions;
use crate::{
    discord::testing::Asked,
    testing::{
        CHANNEL, GUILD, ME, MODERATORS, Scene, TARGET, change_settings, message, recent_id, scene,
    },
};

const PICK: u8 = 2;
const PRESS: u8 = 3;
const TYPE: u8 = 4;
const SEND: u8 = 5;
const ADA: &str = "400000000000000004";

async fn with_commands(name: &str, commands: Value) -> Scene {
    let scene = scene(name).await;
    change_settings(&scene.app, |data| data["commands"]["custom"] = commands).await;
    scene
}

impl Scene {
    async fn says(&self, text: &str) -> Vec<Asked> {
        let asked = self.happens("MESSAGE_CREATE", message(text, &[MODERATORS]));
        asked.await
    }

    async fn uses(&self, kind: u8, user_id: &str, data: Value) -> Vec<Asked> {
        let interaction = json!({
            "id": recent_id(0), "application_id": ME, "type": kind, "token": "abc",
            "guild_id": GUILD, "channel_id": CHANNEL, "data": data,
            "member": {
                "user": { "id": user_id, "username": "ada" }, "roles": [MODERATORS],
                "permissions": "0",
            },
        });
        self.happens("INTERACTION_CREATE", interaction).await
    }

    /// Gets how each run went, and why it ended.
    async fn runs(&self) -> Vec<(Status, Option<String>, i32)> {
        let mut connection = self.app.database.get().await.unwrap();
        custom_command_run::table
            .order(custom_command_run::id)
            .select((
                custom_command_run::status,
                custom_command_run::message,
                custom_command_run::steps_run,
            ))
            .load(&mut connection)
            .await
            .unwrap()
    }

    /// Makes everything that waits due, and lets it go on.
    async fn time_passes(&self) -> Vec<Asked> {
        let mut connection = self.app.database.get().await.unwrap();
        diesel::update(custom_command_session::table)
            .set(custom_command_session::due_at.eq(Timestamp::now()))
            .execute(&mut connection)
            .await
            .unwrap();
        continue_sessions(&self.app).await.unwrap();
        self.discord.asked()
    }
}

/// Gets the text of the last message that was sent or changed.
fn said(asked: &[Asked]) -> &str {
    let mut said = asked.iter().rev().filter_map(|asked| {
        let content = asked.body["content"].as_str();
        content.or_else(|| asked.body["embeds"][0]["description"].as_str())
    });
    said.next().unwrap_or_default()
}

fn shown(asked: &[Asked]) -> &Asked {
    let mut shown = asked.iter().rev();
    let is_shown = |asked: &&Asked| !asked.body["components"].is_null();
    shown.find(is_shown).unwrap()
}

fn say(text: &str) -> Value {
    json!({ "type": "Reply", "template": { "content": text } })
}

#[tokio::test]
async fn reads_what_was_typed_and_picked() {
    let commands = json!([{
        "name": "paint", "aliases": ["p"],
        "arguments": [
            { "name": "who", "description": "Who.", "type": "member", "required": true },
            { "name": "coats", "description": "Coats.", "type": "integer", "min": 1, "max": 3 },
            { "name": "gloss", "description": "Gloss.", "type": "boolean", "flag": true,
                "short": "g" },
            { "name": "why", "description": "Why.", "type": "text" },
        ],
        "steps": [
            { "type": "SetVariable", "name": "coats", "value": "coalesce(args.coats, 2)" },
            say("${args.who.username} x${vars.coats} ${args.gloss} ${args.why}"),
        ],
    }]);
    let scene = with_commands("custom_arguments", commands).await;

    let asked = scene
        .says(&format!("!p <@{TARGET}> 3 because -g it's red"))
        .await;
    assert_eq!(said(&asked), "grace x3 true because it's red");
    let asked = scene.says(&format!("!paint {TARGET} fun")).await;
    assert_eq!(said(&asked), "grace x2 false fun");

    let asked = scene.says(&format!("!paint {TARGET} 9")).await;
    let why = "Use a number of at most 3.";
    assert!(asked.last().unwrap().raw.contains(why), "{asked:?}");
    let asked = scene.says("!paint").await;
    assert!(asked.last().unwrap().raw.contains("who"));
    let runs = scene.runs().await;
    assert_eq!(runs[0], (Status::Completed, None, 2));
    let why = Some(format!("coats: {why}"));
    assert_eq!(runs[2], (Status::InvalidArguments, why, 0));
    let why = Some("who: This argument is required.".to_owned());
    assert_eq!(runs[3], (Status::InvalidArguments, why, 0));

    let users = json!({
        "users": { TARGET: { "id": TARGET, "username": "grace" } },
        "members": { TARGET: { "roles": [] } },
    });
    let options = json!([
        { "name": "who", "type": 6, "value": TARGET },
        { "name": "coats", "type": 4, "value": 1 },
    ]);
    let paint = json!({ "name": "paint", "options": options, "resolved": users });
    let asked = scene.uses(PICK, ADA, paint).await;
    assert_eq!(asked[0].body["type"], 5);
    assert_eq!(said(&asked), "grace x1 false ");

    let asked = scene.says("!help p").await;
    let help = &asked.last().unwrap().raw;
    assert!(
        help.contains("paint <who> [coats] [--gloss] [why]"),
        "{help}"
    );
}

#[tokio::test]
async fn goes_on_once_a_prompt_is_answered() {
    let form = json!({ "title": "Why?", "fields": [{ "name": "why", "label": "Why" }] });
    let commands = json!([{
        "name": "ask",
        "steps": [
            { "type": "SetVariable", "name": "start", "value": "1" },
            {
                "type": "Prompt", "id": "color", "template": { "content": "Which?" },
                "choices": [
                    { "value": "red", "label": "Red", "steps": [say("Red it is.")] },
                    { "value": "blue", "label": "Blue", "form": form },
                ],
            },
            say("${steps.color.choice}: ${steps.color.form.why} by ${steps.color.user.username}"),
        ],
    }]);
    let scene = with_commands("custom_prompts", commands).await;

    let asked = scene.uses(PICK, ADA, json!({ "name": "ask" })).await;
    let prompt = shown(&asked).body["components"].clone();
    let red = json!({ "custom_id": prompt[0]["components"][0]["custom_id"] });
    let blue = json!({ "custom_id": prompt[0]["components"][1]["custom_id"] });
    assert_eq!(scene.runs().await[0].0, Status::Paused);

    let asked = scene.uses(PRESS, TARGET, red.clone()).await;
    assert_eq!(asked[0].body["type"], 4, "someone else can't answer");
    // A form asks first, and what was typed is there for later steps.
    let asked = scene.uses(PRESS, ADA, blue).await;
    let form = &asked[0].body;
    assert_eq!(
        (&form["type"], &form["data"]["title"]),
        (&json!(9), &json!("Why?"))
    );
    let typed = json!([{ "type": 18, "component": {
        "type": 4, "custom_id": "why", "value": " calm ",
    } }]);
    let form = json!({ "custom_id": form["data"]["custom_id"], "components": typed });
    let asked = scene.uses(SEND, ADA, form).await;
    assert_eq!(asked[0].body["type"], 7);
    let buttons = &asked[0].body["data"]["components"][0]["components"];
    assert_eq!(buttons[0]["style"], 2);
    assert!(buttons[0]["disabled"] == true && buttons[1]["disabled"] == true);
    assert_eq!(said(&asked), "blue: calm by ada");
    assert_eq!(scene.runs().await[1], (Status::Completed, None, 1));

    // It can only be answered once.
    let asked = scene.uses(PRESS, ADA, red).await;
    assert_eq!(asked.len(), 1);
    assert_eq!(scene.runs().await.len(), 2);

    // Without an answer the buttons go, and so does the rest of the command.
    let asked = scene.uses(PICK, ADA, json!({ "name": "ask" })).await;
    let blue = shown(&asked).body["components"][0]["components"][1]["custom_id"].clone();
    let asked = scene.time_passes().await;
    assert!(asked[0].what.starts_with("PATCH webhooks/"), "{asked:?}");
    assert_eq!(asked[0].body, json!({ "components": [] }));
    let asked = scene.uses(PRESS, ADA, json!({ "custom_id": blue })).await;
    assert_eq!(asked[0].body["type"], 4);
}

#[tokio::test]
async fn counts_presses_and_goes_on_in_loops() {
    let commands = json!([
        {
            "name": "vote",
            "steps": [
                {
                    "type": "Prompt", "id": "vote", "template": { "content": "Vote!" },
                    "allowed": "members_with_access", "presses": "many",
                    "choices": [{ "value": "yes", "label": "Yes", "steps": [
                        { "type": "Remember", "scope": "server", "key": "yes", "value": "1",
                            "operation": "add" },
                    ] }],
                    "expired": [
                        { "type": "Recall", "id": "yes", "scope": "server", "key": "yes" },
                        say("${steps.yes.value} said yes."),
                    ],
                },
                say("Done voting."),
            ],
        },
        {
            "name": "turns",
            "steps": [
                { "type": "Repeat", "condition": "true", "limit": 2, "steps": [
                    { "type": "Prompt", "id": "turn", "template": { "content": "Turn" },
                        "in_place": true, "choices": [{ "value": "go", "label": "Go" }] },
                ] },
                say("Over."),
            ],
        },
    ]);
    let scene = with_commands("custom_loops", commands).await;

    let asked = scene.says("!vote").await;
    let yes = &shown(&asked).body["components"][0]["components"][0]["custom_id"];
    let yes = json!({ "custom_id": yes });
    for user in [ADA, TARGET] {
        let asked = scene.uses(PRESS, user, yes.clone()).await;
        assert_eq!(asked[0].body["type"], 6);
    }
    let asked = scene.uses(PRESS, ADA, yes).await;
    assert_eq!(asked[0].body["type"], 4, "nobody votes twice");
    let asked = scene.time_passes().await;
    let said_all: Vec<_> = asked.iter().map(|asked| &asked.body["content"]).collect();
    assert!(said_all.contains(&&json!("2 said yes.")), "{said_all:?}");
    assert_eq!(said(&asked), "Done voting.");

    // Each turn takes over the message of the one before.
    let mut asked = scene.uses(PICK, ADA, json!({ "name": "turns" })).await;
    for turn in 1..=2 {
        let go = &shown(&asked).body["components"][0]["components"][0]["custom_id"];
        asked = scene.uses(PRESS, ADA, json!({ "custom_id": go })).await;
        let is_over = said(&asked) == "Over.";
        assert_eq!(is_over, turn == 2, "{asked:?}");
        if !is_over {
            assert!(shown(&asked).what.ends_with("/@original"));
        }
    }
}

#[tokio::test]
async fn punishes_waits_and_reports() {
    let punish = json!({
        "type": "Punish", "id": "warn", "action": "Warn", "user": "args.who",
        "reason": "Paint on ${args.who.mention}", "respond": true,
    });
    let commands = json!([
        {
            "name": "splash", "cooldown": { "scope": "guild", "duration": "1h" },
            "arguments": [
                { "name": "who", "description": "Who.", "type": "user", "required": true },
            ],
            "steps": [
                punish,
                { "type": "GetInfractions", "id": "past", "user": "args.who" },
                { "type": "ForEach", "list": "steps.past.infractions", "as": "one", "steps": [
                    { "type": "SetVariable", "name": "last", "value": "one.id" },
                ] },
                { "type": "Schedule", "delay": "1h", "steps": [
                    say("${steps.past.count} so far, last ${vars.last}."),
                ] },
            ],
        },
        {
            "name": "broken",
            "steps": [
                { "type": "SetNickname", "id": "name", "user": "executor_id",
                    "nickname": "Red", "on_error": "continue" },
                { "type": "If", "condition": "!steps.name.ok", "then": [
                    { "type": "DeleteInfraction", "infraction": "40" },
                ] },
                say("Never said."),
            ],
        },
        { "name": "quiet", "steps": [{ "type": "Stop" }] },
    ]);
    let scene = with_commands("custom_actions", commands).await;
    let member = json!({ "user": { "id": ADA, "username": "ada" }, "roles": [MODERATORS] });
    let path = format!("guilds/{GUILD}/members/{ADA}");
    scene.discord.answer(&format!("GET {path}"), 200, member);
    scene
        .discord
        .answer(&format!("PATCH {path}"), 403, json!({ "code": 50013 }));

    let asked = scene.says(&format!("!splash {TARGET}")).await;
    assert!(asked.iter().any(|asked| asked.raw.contains(TARGET)));
    assert_eq!(scene.runs().await[0], (Status::Completed, None, 5));
    let asked = scene.time_passes().await;
    assert_eq!(said(&asked), "1 so far, last 1.");
    scene.app.tasks.close();
    scene.app.tasks.wait().await;
    scene.app.tasks.reopen();
    let asked = scene.says(&format!("!splash {TARGET}")).await;
    assert!(asked.last().unwrap().raw.contains("<t:"));
    assert_eq!(scene.runs().await[2].0, Status::CooledDown);

    let asked = scene.says("!broken").await;
    let why = "That infraction doesn't exist in this server.";
    assert!(asked.last().unwrap().raw.contains(why), "{asked:?}");
    let runs = scene.runs().await;
    assert_eq!(runs[3], (Status::Failed, Some(why.to_owned()), 3));

    let asked = scene.uses(PICK, ADA, json!({ "name": "quiet" })).await;
    assert_eq!(said(&asked), "Done.");
}

#[tokio::test]
async fn suggests_keys_of_a_table() {
    let scene = scene("custom_tables").await;
    change_settings(&scene.app, |data| {
        data["commands"]["tables"] = json!([{ "name": "paints", "entries": [
            { "key": "Dark red", "value": "#800" }, { "key": "Red", "value": "#f00" },
            { "key": "Blue", "value": "#00f" },
        ] }]);
        data["commands"]["custom"] = json!([{
            "name": "paint",
            "arguments": [{ "name": "color", "description": "Color.", "type": "string",
                "autocomplete": "paints", "required": true }],
            "steps": [
                { "type": "Lookup", "id": "paint", "table": "paints", "key": "${args.color}" },
                say("${steps.paint.value}"),
            ],
        }]);
    })
    .await;
    let options = json!([{ "name": "color", "type": 3, "value": " RED", "focused": true }]);
    let typing = json!({ "name": "paint", "options": options });
    let asked = scene.uses(TYPE, ADA, typing).await;
    let choices = json!([
        { "name": "Red", "value": "Red" }, { "name": "Dark red", "value": "Dark red" },
    ]);
    assert_eq!(
        asked[0].body,
        json!({ "type": 8, "data": { "choices": choices } })
    );
    let asked = scene.says("!paint dark").await;
    assert_eq!(said(&asked), "");
    let asked = scene.says("!paint blue").await;
    assert_eq!(said(&asked), "#00f");
}
