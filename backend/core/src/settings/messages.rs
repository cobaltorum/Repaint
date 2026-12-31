//! The messages a server wrote itself, ready to fill in.

use std::collections::HashMap;

use repaint_config::{
    AUTOMOD_VARIABLES, Guild, INFRACTION_VARIABLES,
    infractions::{InfractionAction, MessageAction},
    thresholds::{THRESHOLD_VARIABLES, ThresholdAction},
    tiers::{Limit, ServerLimits},
};
use repaint_responses::{
    Compiled, Format, Kind, Object, TemplateError, Variables, compile, definition,
};

/// A server's own messages.
#[derive(Default)]
pub struct Messages {
    /// Its versions of Repaint's messages, by key.
    pub overrides: HashMap<String, Compiled>,
    /// By the ID its settings give them.
    pub automod: HashMap<String, Compiled>,
    /// Those sent after punishments, by their place: `Warn:0`, or `threshold:<ID>:0`.
    pub infractions: HashMap<String, Compiled>,
}

impl Messages {
    pub fn compile(settings: &Guild, limits: &ServerLimits) -> Result<Self, TemplateError> {
        let mut messages = Self::default();

        for response in &settings.responses.overrides {
            // The settings' own checks already refuse a key that doesn't exist.
            let Some(definition) = definition(&response.key) else {
                continue;
            };
            let compiled = compile(
                &response.template,
                &definition.variables,
                definition.kind,
                definition.format,
                response.enabled,
            )?;
            messages.overrides.insert(response.key.clone(), compiled);
        }

        let allowed = limits.get(Limit::AutomodMessages) as usize;
        for message in settings.automod.messages.iter().take(allowed) {
            let compiled = compile_message(&message.template, &AUTOMOD_VARIABLES)?;
            messages.automod.insert(message.id.clone(), compiled);
        }

        messages.compile_infractions(settings)?;
        Ok(messages)
    }

    fn compile_infractions(&mut self, settings: &Guild) -> Result<(), TemplateError> {
        let actions = &settings.infractions.actions;
        let with_roles = [
            ("Warn", &actions.Warn),
            ("Mute", &actions.Mute),
            ("Unmute", &actions.Unmute),
        ];
        let with_roles = with_roles.into_iter().flat_map(|(punishment, actions)| {
            actions
                .iter()
                .enumerate()
                .filter_map(move |(index, action)| match action {
                    InfractionAction::CreateMessage(message) => {
                        Some((punishment, index, &message.template))
                    }
                    _ => None,
                })
        });
        let messages = [
            ("Kick", &actions.Kick),
            ("Ban", &actions.Ban),
            ("Unban", &actions.Unban),
        ];
        let messages = messages.into_iter().flat_map(|(punishment, actions)| {
            actions.iter().enumerate().map(move |(index, action)| {
                let MessageAction::CreateMessage(message) = action;
                (punishment, index, &message.template)
            })
        });
        for (punishment, index, template) in with_roles.chain(messages) {
            let compiled = compile_message(template, &INFRACTION_VARIABLES)?;
            self.infractions
                .insert(format!("{punishment}:{index}"), compiled);
        }

        for threshold in &settings.infractions.thresholds {
            for (index, action) in threshold.actions.iter().enumerate() {
                let template = match action {
                    ThresholdAction::CreateMessage(message) => &message.template,
                    ThresholdAction::DirectMessage(message) => &message.template,
                    _ => continue,
                };
                let compiled = compile_message(template, &THRESHOLD_VARIABLES)?;
                self.infractions
                    .insert(format!("threshold:{}:{index}", threshold.id), compiled);
            }
        }
        Ok(())
    }
}

fn compile_message(template: &Object, variables: &Variables) -> Result<Compiled, TemplateError> {
    compile(template, variables, Kind::Normal, Format::Message, true)
}
