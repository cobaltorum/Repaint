//! The variables a command's expressions and messages can use.

use std::sync::{Arc, LazyLock};

use indexmap::IndexSet;
use repaint_responses::{VariableDefinition, VariableGroup};
use serde_json::{Value, json};

use super::steps::{Action, Step};
use super::{Argument, ArgumentType};
use crate::variables::{
    Variable, list_variable, or_empty, shared_group, text_list_variable, variable,
};

/// What every command knows before its arguments.
pub fn base_variables() -> &'static Arc<VariableGroup> {
    static BASE: LazyLock<Arc<VariableGroup>> = LazyLock::new(|| {
        let mut variables = VariableGroup::clone(shared_group("common"));
        let executor = shared_group("executor_member").iter();
        variables.extend(executor.map(|(name, definition)| (name.clone(), definition.clone())));
        variables.extend([
            variable("command_name", "The name of the command.", "review"),
            variable(
                "channel_id",
                "The ID of the channel the command ran in.",
                "234567890123456789",
            ),
            variable(
                "channel_name",
                "The name of the channel the command ran in.",
                "general",
            ),
            variable(
                "channel_mention",
                "A mention of the channel the command ran in.",
                "<#234567890123456789>",
            ),
        ]);
        Arc::new(variables)
    });
    &BASE
}

/// An infraction's details, named without `infraction_`.
static INFRACTION: LazyLock<VariableGroup> = LazyLock::new(|| {
    let details = shared_group("infraction").iter();
    details
        .map(|(name, definition)| {
            let name = name.strip_prefix("infraction_").unwrap_or(name);
            (name.to_owned(), definition.clone())
        })
        .collect()
});

fn nullable((name, definition): Variable) -> Variable {
    (name, or_empty(&definition))
}

/// Copies a group with something in front of every name.
fn prefixed(prefix: &str, group: &VariableGroup, is_nullable: bool) -> Vec<Variable> {
    let copy = |(name, definition): (&String, &Arc<VariableDefinition>)| {
        let definition = if is_nullable {
            or_empty(definition)
        } else {
            definition.clone()
        };
        (format!("{prefix}{name}"), definition)
    };
    group.iter().map(copy).collect()
}

/// The fields of a list's items, under the name a For Each step gives the item.
pub(super) fn item_variables(name: &str, items: &VariableGroup) -> Vec<Variable> {
    prefixed(&format!("{name}."), items, false)
}

/// What an argument provides, such as `args.user` and `args.user.mention`.
pub fn argument_variables(argument: &Argument) -> VariableGroup {
    let name = format!("args.{}", argument.name);
    let kind = argument.r#type;
    let is_nullable =
        !argument.required && argument.default.is_none() && kind != ArgumentType::Boolean;

    let main = |example: Value| variable(&name, &argument.description, example);
    let detail = |detail: &str, description: &str, example: Value| {
        variable(format!("{name}.{detail}"), description, example)
    };
    let person = |group: &str| {
        let mut variables = vec![main(json!("123456789012345678"))];
        variables.extend(prefixed(&format!("{name}."), shared_group(group), false));
        variables
    };

    let variables = match kind {
        ArgumentType::Word | ArgumentType::Text => vec![main(json!("example"))],
        ArgumentType::Integer | ArgumentType::Number => vec![main(json!(3))],
        ArgumentType::Boolean => vec![main(json!(true))],
        ArgumentType::Choice => {
            let first = argument.choices.first();
            let value = first.map_or("", |choice| &choice.value);
            let label = first.map_or("", |choice| &choice.name);
            vec![
                main(json!(value)),
                detail("name", "The name of the chosen option.", json!(label)),
            ]
        }
        ArgumentType::Duration => vec![
            main(json!("1h")),
            nullable(detail(
                "ms",
                "The duration in milliseconds, or empty when permanent.",
                json!(3_600_000),
            )),
        ],
        ArgumentType::User => person("user"),
        ArgumentType::Member => person("member"),
        ArgumentType::Channel => vec![
            main(json!("234567890123456789")),
            detail("name", "The channel's name.", json!("general")),
            detail(
                "mention",
                "A mention of the channel.",
                json!("<#234567890123456789>"),
            ),
        ],
        ArgumentType::Role => vec![
            main(json!("234567890123456789")),
            detail("name", "The role's name.", json!("general")),
            detail(
                "mention",
                "A mention of the role.",
                json!("<@&234567890123456789>"),
            ),
        ],
    };
    variables
        .into_iter()
        .map(|variable| {
            if is_nullable {
                nullable(variable)
            } else {
                variable
            }
        })
        .collect()
}

/// What a step with an ID leaves for later ones, under `steps.<id>.`.
pub fn step_variables(id: &str, action: &Action) -> VariableGroup {
    let prefix = format!("steps.{id}.");
    let output = |name: &str, description: &str, example: Value| {
        variable(format!("{prefix}{name}"), description, example)
    };
    let result = |what: &str| {
        vec![
            output("ok", &format!("Whether {what} succeeded."), json!(true)),
            nullable(output(
                "error",
                "Why it failed, or empty when it succeeded.",
                json!("That member is above you."),
            )),
        ]
    };
    let infraction = || prefixed(&format!("{prefix}infraction."), &INFRACTION, true);

    let variables = match action {
        Action::Reply(_) | Action::SendMessage(_) => vec![output(
            "message.id",
            "The ID of the sent message.",
            json!("345678901234567890"),
        )],
        Action::GetMember(_) => {
            let mut variables = vec![output(
                "found",
                "Whether the member is in the server.",
                json!(true),
            )];
            let member = shared_group("member");
            variables.extend(prefixed(&format!("{prefix}member."), member, true));
            variables
        }
        Action::GetInfractions(_) => {
            let entries = &shared_group("infraction_list")["infraction_list_entries"];
            vec![
                output("count", "How many infractions were found.", json!(2)),
                list_variable(
                    format!("{prefix}infractions"),
                    "The infractions, newest first.",
                    entries.items.clone(),
                ),
            ]
        }
        Action::Punish(_) => [result("the punishment"), infraction()].concat(),
        Action::UpdateInfraction(_) => [result("the update"), infraction()].concat(),
        Action::AddRoles(_) | Action::RemoveRoles(_) => result("the role change"),
        Action::DirectMessage(_) => {
            let mut variables = result("the direct message");
            variables.push(nullable(output(
                "message.id",
                "The ID of the sent message, or empty when it failed.",
                json!("345678901234567890"),
            )));
            variables
        }
        Action::ManageMessage(_) => result("the message change"),
        Action::EditMessage(_) => result("the edit"),
        Action::DeleteInfraction(_) => result("the deletion"),
        Action::SetNickname(_) => result("the nickname change"),
        Action::Timeout(_) => result("the timeout"),
        Action::Lookup(_) => vec![
            output("found", "Whether the table has the key.", json!(true)),
            nullable(output(
                "key",
                "The entry's key, which is useful when it was picked at random.",
                json!("rules"),
            )),
            nullable(output(
                "value",
                "The entry's value, or empty when missing.",
                json!("A value"),
            )),
        ],
        Action::Recall(_) => vec![
            output("found", "Whether a value is stored.", json!(true)),
            nullable(output(
                "value",
                "The stored value as text, or empty when none is stored.",
                json!("A value"),
            )),
        ],
        Action::Prompt(prompt) => {
            let first = &prompt.choices[..].first();
            let value = first.map_or("confirm", |choice| &choice.value);
            let label = first.map_or("Confirm", |choice| &choice.label);
            let mut variables = vec![
                output(
                    "choice",
                    "The value of the button that was pressed, or the first option chosen.",
                    json!(value),
                ),
                text_list_variable(
                    format!("{prefix}choices"),
                    "The values of every option chosen in a menu, or the pressed button's value.",
                ),
                output(
                    "session",
                    "An ID unique to this prompt, for keys such as votes.",
                    json!("4f1c2a"),
                ),
                output(
                    "choice.label",
                    "The label of the button that was pressed.",
                    json!(label),
                ),
            ];
            let member = shared_group("member");
            variables.extend(prefixed(&format!("{prefix}user."), member, false));

            let forms = prompt
                .choices
                .iter()
                .filter_map(|choice| choice.form.as_ref());
            let names: IndexSet<&str> = forms
                .flat_map(|form| &form.fields)
                .map(|field| field.name.as_str())
                .collect();
            variables.extend(names.into_iter().map(|name| {
                nullable(output(
                    &format!("form.{name}"),
                    &format!(
                        "The answer to the \"{name}\" field, or empty when the button had no form."
                    ),
                    json!("An answer"),
                ))
            }));
            variables
        }
        Action::Leaderboard(_) => {
            let entry = [
                variable("rank", "The member's place, starting at 1.", 1),
                variable("user_id", "The member's ID.", "123456789012345678"),
                variable(
                    "user_mention",
                    "A mention of the member.",
                    "<@123456789012345678>",
                ),
                variable("value", "The member's stored value.", "12"),
            ];
            vec![
                output("count", "How many members are ranked.", json!(3)),
                list_variable(
                    format!("{prefix}entries"),
                    "The ranked members, best first.",
                    entry.into_iter().collect(),
                ),
            ]
        }
        _ => Vec::new(),
    };
    variables.into_iter().collect()
}

impl Step {
    /// What the step leaves for later ones, which is nothing without an ID.
    pub(super) fn variables(&self) -> VariableGroup {
        self.id
            .as_ref()
            .map(|id| step_variables(id, &self.action))
            .unwrap_or_default()
    }
}
