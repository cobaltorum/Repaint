//! What only the dashboard's and dev panel's servers ask for.

use std::sync::Arc;

use repaint_config::{
    AUTOMOD_VARIABLES, Guild, INFRACTION_VARIABLES, Settings,
    custom_commands::{CustomCommand, DONE_TEMPLATE, MessageKind, Preset, base_variables},
    dictionaries::Dictionary,
    guild::User,
    initial,
    moderation::THRESHOLD_VARIABLES,
    tiers::{ServerLimits, Tier},
};
use repaint_responses::{
    Format, Kind, Object, Rendered, RenderedText, TemplateError, VariableGroup, Variables, compile,
    definition, definitions, is_user_response,
};
use serde_json::{Map, Value, json};

use crate::{Answer, checked, take};

pub fn run(name: &str, arguments: Value) -> Answer {
    match name {
        "checkGuild" => {
            let [settings] = take(arguments)?;
            checked::<Guild>(settings)
        }
        "checkUser" => {
            let [settings] = take(arguments)?;
            checked::<User>(settings)
        }
        "listFields" => {
            let [whose]: [String; 1] = take(arguments)?;
            Ok(json!(match whose.as_str() {
                "guild" => Guild::shared().paths(),
                _ => User::shared().paths(),
            }))
        }
        "findTemplateProblem" => {
            let [settings]: [Guild; 1] = take(arguments)?;
            Ok(json!(find_template_problem(&settings)))
        }
        "findLimitProblems" => {
            type Limits = Map<String, Value>;
            let (settings, saved, tier, limits): (Guild, Guild, i64, Limits) = take(arguments)?;

            // No limit is null, since JSON can't hold Infinity.
            let limits = limits
                .iter()
                .map(|(key, limit)| (key.as_str(), limit.as_i64().unwrap_or(i64::MAX)));
            let limits = ServerLimits::new(Tier::from_id(tier).unwrap_or(Tier::Swatch), limits);
            let mut problems = settings.over_limits(&limits, Some(&saved));
            problems.extend(settings.dictionary_problems());

            Ok(json!(problems))
        }
        "findBrokenPatterns" => {
            let [patterns]: [Vec<String>; 1] = take(arguments)?;
            find_broken_patterns(patterns)
        }
        "checkCommand" => {
            let [command] = take(arguments)?;
            Ok(check_command(command))
        }
        "readCommand" => {
            let [command] = take(arguments)?;
            Ok(match CustomCommand::read_draft(command) {
                Ok(command) => json!({ "value": command }),
                Err(issues) => json!({ "issues": issues }),
            })
        }
        "describeCommands" => Ok(describe_commands()),
        "describeResponses" => Ok(describe_responses()),
        "describeVariables" => Ok(json!({
            "infraction": INFRACTION_VARIABLES.merged(),
            "threshold": THRESHOLD_VARIABLES.merged(),
            "automod": AUTOMOD_VARIABLES.merged(),
        })),
        "preview" => {
            let (template, variables, values, format) = take(arguments)?;
            preview(&template, variables, &values, format)
        }
        _ => Err(format!("There's no function called {name}.")),
    }
}

/// What's wrong with the first message that can't be used.
fn find_template_problem(settings: &Guild) -> Option<String> {
    let responses = settings.responses.overrides.iter().filter_map(|response| {
        let definition = definition(&response.key)?;
        let variables = &definition.variables;
        let kind = definition.kind;
        compile(&response.template, variables, kind, definition.format, true).err()
    });

    let messages = settings.automod.messages.iter().filter_map(|message| {
        let variables = &AUTOMOD_VARIABLES;
        compile(
            &message.template,
            variables,
            Kind::Normal,
            Format::Message,
            true,
        )
        .err()
    });

    responses
        .chain(messages)
        .next()
        .map(|problem| problem.message)
}

/// Which patterns of a list can't be used, by their position.
fn find_broken_patterns(patterns: Vec<String>) -> Answer {
    let dictionary =
        json!({ "id": "check", "name": "Check", "type": "Patterns", "entries": patterns });
    let dictionary: Dictionary =
        serde_json::from_value(dictionary).map_err(|error| error.to_string())?;
    let settings = Guild {
        dictionaries: vec![dictionary],
        ..initial()
    };
    let problems = settings.dictionary_problems();
    let positions = problems.iter().filter_map(|problem| {
        let path = json!(problem.path);
        (path[0] == "dictionaries")
            .then(|| path[3].as_u64())
            .flatten()
    });

    Ok(json!(positions.collect::<Vec<_>>()))
}

/// What's wrong with a command, and the variables each step can use besides those every command
/// has. A command whose shape is wrong has none.
fn check_command(command: Value) -> Value {
    let issues = CustomCommand::read(command.clone())
        .err()
        .unwrap_or_default();
    let scopes = CustomCommand::read_draft(command).ok().map(|command| {
        let base = base_variables();
        let scopes = command.scopes().into_iter().map(|(path, scope)| {
            let added = scope
                .iter()
                .filter(|(name, _)| !base.contains_key(*name))
                .map(|(name, variable)| (name.clone(), json!(variable)));
            (path, Value::Object(added.collect()))
        });

        scopes.collect::<Map<_, _>>()
    });

    json!({ "issues": issues, "scopes": scopes })
}

/// What someone who edits custom commands can choose from.
fn describe_commands() -> Value {
    let messages = MessageKind::ALL.iter().map(|kind| {
        let fallback = kind.default_response().and_then(definition);
        let responses = kind.responses().map(|(key, label)| json!({ "key": key, "label": label }));
        let message = json!({
            "variables": kind.variables().merged(),
            "responses": responses.collect::<Vec<_>>(),
            "defaultLabel": fallback.map_or("Done.", |fallback| &fallback.label),
            "template": fallback.map_or_else(|| DONE_TEMPLATE.clone(), |found| json!(found.template)),
        });

        (name_of(kind), message)
    });

    let presets = Preset::ALL.iter().map(|preset| {
        json!({
            "name": preset,
            "command": CustomCommand::read_draft(preset.command("command")).ok(),
        })
    });

    json!({
        "variables": **base_variables(),
        "messages": messages.collect::<Map<_, _>>(),
        "presets": presets.collect::<Vec<_>>(),
    })
}

fn name_of(kind: &MessageKind) -> String {
    json!(kind).as_str().unwrap_or_default().to_owned()
}

/// The messages a server can change.
fn describe_responses() -> Value {
    let responses = definitions()
        .iter()
        .filter(|(key, _)| !is_user_response(key))
        .map(|(key, definition)| {
            let attachments = definition.attachments.iter().map(|(name, file)| {
                let file = json!({
                    "label": file.label,
                    "description": file.description,
                    "filename": file.filename,
                });
                (name.clone(), file)
            });

            json!({
                "key": key,
                "label": definition.label,
                "format": definition.format,
                "template": definition.template,
                "variables": definition.variables.merged(),
                "attachments": attachments.collect::<Map<_, _>>(),
            })
        });

    responses.collect()
}

/// Renders a message that's being edited.
fn preview(template: &Object, variables: VariableGroup, values: &Object, format: Format) -> Answer {
    let invalid = |message: &str, path: &[_]| json!({ "status": "invalid", "message": message, "path": path });
    let variables = Variables::new(vec![Arc::new(variables)]);
    let compiled = match compile(template, &variables, Kind::Normal, format, true) {
        Ok(compiled) => compiled,
        Err(TemplateError { message, path }) => return Ok(invalid(&message, &path)),
    };
    let skipped = json!({ "status": "skipped" });
    if format == Format::Text {
        let rendered = compiled
            .render_text(values)
            .map_err(|error| error.to_string())?;
        return Ok(match rendered {
            RenderedText::Ready(text) => json!({ "status": "text", "text": text }),
            RenderedText::Skipped(_) => skipped,
            RenderedText::Invalid(issue) => invalid(&issue.message, &issue.path),
        });
    }

    let rendered = compiled.render(values).map_err(|error| error.to_string())?;

    Ok(match rendered {
        Rendered::Ready { body, shortened } => {
            json!({ "status": "ready", "body": body, "shortened": shortened })
        }
        Rendered::Skipped(_) => skipped,
        Rendered::Invalid(issue) => invalid(&issue.message, &issue.path),
    })
}
