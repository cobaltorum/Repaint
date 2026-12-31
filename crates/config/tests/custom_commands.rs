//! What custom commands do beyond the recorded answers.

use std::collections::HashMap;

use repaint_config::custom_commands::{CustomCommand, Outcome, TestInput, TestRun};
use repaint_config::expressions::Outside;
use repaint_config::{Guild, Settings, initial};
use serde_json::{Value, json};

fn test(steps: Value) -> TestRun {
    let command = CustomCommand::read(json!({ "name": "test", "steps": steps }));
    let input = TestInput {
        args: HashMap::new(),
        tables: Vec::new(),
        presses: HashMap::new(),
    };
    let mut outside = Outside {
        now: 0,
        random: &mut || 0.5,
    };
    command.expect("it passes").test(&input, &mut outside)
}

#[test]
fn stops_text_that_keeps_growing() {
    for grow in [
        "vars.a + vars.a",
        r#"replace(vars.a, "x", vars.a)"#,
        "reveal(vars.a, \"\", vars.a)",
    ] {
        let run = test(json!([
            { "type": "SetVariable", "name": "a", "value": "\"xxxx\"" },
            { "type": "Repeat", "condition": "true", "limit": 50, "steps": [
                { "type": "SetVariable", "name": "a", "value": grow },
            ] },
        ]));
        assert_eq!(run.outcome, Outcome::Errored, "{grow}");
        assert_eq!(
            run.reason.as_deref(),
            Some("The expression made more than 100,000 characters of text.")
        );
    }
}

#[test]
fn refuses_steps_as_deep_as_json_can_be() {
    let mut steps = json!([]);
    for _ in 0..60 {
        steps = json!([{ "type": "If", "condition": "true", "then": steps }]);
    }
    let issues =
        CustomCommand::read(json!({ "name": "deep", "steps": steps })).expect_err("it's too deep");
    assert_eq!(issues[0].message, "Steps can nest at most 8 levels deep.");
}

#[test]
fn turns_commands_on_and_off() {
    let mut guild: Guild = initial();
    assert!(guild.is_command_on("ban"));
    assert!(!guild.is_command_on("Request Ban"), "it's off by default");
    assert!(!guild.is_command_on("reports"), "its feature is off");

    guild.message_reports.enabled = true;
    guild.quick_actions.purges.enabled = true;
    assert!(guild.is_command_on("reports"));
    assert!(guild.is_command_on("quick"));

    let overrides = json!({ "ban": { "enabled": false }, "Request Ban": { "enabled": true } });
    guild = Guild::read(json!({ "commands": { "overrides": overrides } })).expect("it passes");
    assert!(!guild.is_command_on("ban"));
    assert!(!guild.is_command_on("Request Ban"), "its feature is off");
    guild.ban_requests.enabled = true;
    assert!(guild.is_command_on("Request Ban"));
}

#[test]
fn says_what_is_wrong_with_an_old_punishment_command() {
    let old = json!({ "commands": { "punishments": [{ "name": "old" }] } });
    let issues = Guild::read(old).expect_err("it has no action");
    assert!(issues.iter().all(|issue| issue.path.len() > 3));
}
