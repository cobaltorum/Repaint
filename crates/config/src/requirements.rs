//! What someone needs in Discord to have Repaint do something for them. Without it, the dashboard
//! would let its users go around their own permissions.

use std::collections::HashSet;

use indexmap::IndexMap;
use serde::Serialize;
use serde_json::{Value, json};

use crate::Guild;
use crate::detection::RiskCheck;
use crate::join_protection::ScreeningAction;
use crate::revision::stable_json;
use crate::rules::choices;

choices! {
    /// A Discord permission, by the name people see.
    pub enum NeededPermission {
        BanMembers = "Ban Members",
        KickMembers = "Kick Members",
        TimeoutMembers = "Timeout Members",
        ManageMessages = "Manage Messages",
        ManageNicknames = "Manage Nicknames",
        ViewAuditLog = "View Audit Log",
    }
}

use NeededPermission::{
    BanMembers, KickMembers, ManageMessages, ManageNicknames, TimeoutMembers, ViewAuditLog,
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Need {
    Permission {
        permission: NeededPermission,
    },
    /// Being able to give and take this role.
    Role {
        #[serde(rename = "roleId")]
        role_id: String,
    },
    /// Being able to give and take any role Repaint can.
    AnyRole,
}

impl From<NeededPermission> for Need {
    fn from(permission: NeededPermission) -> Self {
        Self::Permission { permission }
    }
}

/// Something a setting makes Repaint do, and what doing it by hand takes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Requirement {
    /// The setting in words, such as `automod rule "Spam"`.
    pub setting: String,
    pub need: Need,
}

impl Guild {
    /// Finds what saving these settings takes that the `saved` ones didn't. A setting that's
    /// changed in any way counts as new.
    pub fn new_requirements(&self, saved: &Self) -> Vec<Requirement> {
        let known: HashSet<String> = saved.keyed_requirements().into_keys().collect();
        let requirements = self.keyed_requirements().into_iter();
        requirements
            .filter(|(key, _)| !known.contains(key))
            .map(|(_, requirement)| requirement)
            .collect()
    }

    /// Everything these settings take.
    pub fn requirements(&self) -> Vec<Requirement> {
        self.keyed_requirements().into_values().collect()
    }

    /// The same, by what the setting does and what it takes.
    fn keyed_requirements(&self) -> IndexMap<String, Requirement> {
        let mut found = Found::default();

        let automod = &self.automod;
        if automod.enabled {
            for rule in automod.rules.iter().filter(|rule| rule.enabled) {
                let setting = format!("automod rule \"{}\"", rule.name);
                found.within(format!("automod:{}", rule.id), setting, rule);
            }
            for rule in automod.native_rules.iter().filter(|rule| rule.enabled) {
                let setting = format!("native AutoMod rule \"{}\"", rule.name);
                found.within(format!("native:{}", rule.rule_id), setting, rule);
            }
            for rule in automod.name_rules.iter().filter(|rule| rule.enabled) {
                let setting = format!("name rule \"{}\"", rule.name);
                found.within(format!("name-rule:{}", rule.id), setting, rule);
            }
            if automod.dehoist_names {
                found.fixed(
                    "dehoist",
                    "removing leading symbols from names",
                    ManageNicknames,
                );
            }
        }

        for threshold in &self.infractions.thresholds {
            found.within(
                format!("threshold:{}", threshold.id),
                "an infraction threshold",
                &threshold.actions,
            );
        }
        if let Value::Object(punishments) = json!(self.infractions.actions) {
            for (punishment, actions) in punishments {
                found.within(
                    format!("infraction-actions:{punishment}"),
                    format!("the actions after a {}", punishment.to_lowercase()),
                    actions,
                );
            }
        }
        for command in self
            .commands
            .custom
            .iter()
            .filter(|command| command.enabled)
        {
            found.within(
                format!("command:{}", command.name),
                format!("the /{} command", command.name),
                command,
            );
        }

        let joins = &self.join_protection;
        if joins.screen_joins {
            let needs = match joins.screening_action {
                ScreeningAction::None => Vec::new(),
                ScreeningAction::AddRoles => joins.screening_roles.iter().map(role).collect(),
                ScreeningAction::Kick => vec![KickMembers.into()],
                ScreeningAction::Ban => vec![BanMembers.into()],
            };
            let value = json!([joins.screening_action, joins.screening_roles]);
            found.add("join-screening", "join screening", &value, needs);
        }
        let reports = &self.message_reports;
        if reports.enabled && reports.automation.delete_message_on_resolve {
            found.fixed(
                "delete-on-resolve",
                "deleting messages when reports are resolved",
                ManageMessages,
            );
        }

        let detection = &self.detection;
        if detection.enabled {
            // These checks read what Discord shows only with a permission.
            let risk = &detection.risk_analysis;
            if risk.is_on(RiskCheck::BannedName) {
                found.add(
                    "risk:banned_name",
                    "comparing names with banned members'",
                    &json!(risk.banned_name),
                    vec![BanMembers.into()],
                );
            }
            if risk.is_on(RiskCheck::LinkedBanned) {
                found.fixed(
                    "risk:linked_banned",
                    "telling of accounts linked to banned ones",
                    BanMembers,
                );
            }
            if risk.is_on(RiskCheck::QuickReturn) {
                found.fixed(
                    "risk:quick_return",
                    "telling of quick returns",
                    ViewAuditLog,
                );
            }
            for flow in detection.flows.iter().filter(|flow| flow.enabled) {
                let setting = format!("AI Auto Moderation flow \"{}\"", flow.name);
                found.within(format!("flow:{}", flow.id), setting, &flow.levels);
            }
        }
        if self.ban_requests.enabled && self.ban_requests.automatically_timeout {
            found.fixed(
                "ban-request-timeout",
                "timing out members under a ban request",
                TimeoutMembers,
            );
        }
        found.0
    }
}

#[derive(Default)]
struct Found(IndexMap<String, Requirement>);

impl Found {
    fn add(&mut self, id: &str, setting: &str, value: &Value, needs: Vec<Need>) {
        let state = format!("{id}:{}", stable_json(value));
        for need in needs {
            let key = format!("{state}:{}", json!(need));
            let setting = setting.to_owned();
            self.0.insert(key, Requirement { setting, need });
        }
    }

    /// Adds a setting that's only on or off.
    fn fixed(&mut self, id: &str, setting: &str, permission: NeededPermission) {
        self.add(id, setting, &Value::Bool(true), vec![permission.into()]);
    }

    /// Adds a setting that takes whatever the actions in it do.
    fn within(&mut self, id: String, setting: impl AsRef<str>, value: impl Serialize) {
        let value = json!(value);
        let mut needs = Vec::new();
        find_needs(&value, &mut needs);
        self.add(&id, setting.as_ref(), &value, needs);
    }
}

fn role(id: impl ToString) -> Need {
    let role_id = id.to_string();
    Need::Role { role_id }
}

/// Looks through settings for actions, however deep they are. Going by their saved form means no
/// kind of step or action can be forgotten here when it holds others.
fn find_needs(value: &Value, needs: &mut Vec<Need>) {
    match value {
        Value::Array(items) => {
            for item in items {
                find_needs(item, needs);
            }
        }
        Value::Object(fields) => {
            needs.extend(needs_of(value));
            for field in fields.values() {
                find_needs(field, needs);
            }
        }
        _ => {}
    }
}

/// What one action takes.
fn needs_of(action: &Value) -> Vec<Need> {
    match action["type"].as_str().unwrap_or_default() {
        "AddRoles" | "RemoveRoles" => {
            let roles = action["roles"].as_array().into_iter().flatten();
            roles.filter_map(Value::as_str).map(role).collect()
        }
        "SetRoles" => vec![Need::AnyRole],
        "CreateInfractions" => [
            ("mute", TimeoutMembers),
            ("kick", KickMembers),
            ("ban", BanMembers),
        ]
        .into_iter()
        .filter(|(kind, _)| action[kind].is_object())
        .map(|(_, permission)| permission.into())
        .collect(),
        "Punish" | "Infraction" => match action["action"].as_str().unwrap_or_default() {
            "Mute" | "Unmute" => vec![TimeoutMembers.into()],
            "Kick" => vec![KickMembers.into()],
            "Ban" | "Unban" => vec![BanMembers.into()],
            _ => Vec::new(),
        },
        "Timeout" | "UpdateInfraction" => vec![TimeoutMembers.into()],
        // Undoing lifts a timeout or a ban, whichever the infraction turns out to be.
        "DeleteInfraction" if action["undo"] != false => {
            vec![TimeoutMembers.into(), BanMembers.into()]
        }
        "Delete" | "DeleteContent" | "ManageMessage" => vec![ManageMessages.into()],
        "Rename" | "SetNickname" => vec![ManageNicknames.into()],
        _ => Vec::new(),
    }
}
