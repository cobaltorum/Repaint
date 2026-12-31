//! Who can open a server's dashboard.

use crate::rules::{Rule, id, list, settings, switch};

const ADMINISTRATOR: u64 = 8;
const MANAGE_SERVER: u64 = 32;

settings! {
    /// Besides the owner, administrators and members with Manage Server.
    pub struct Dashboard {
        pub users: Vec<String> = grants(),
        pub roles: Vec<String> = grants(),

        /// Who can open the moderation dashboard only. It doesn't let them change settings, or
        /// review reports, ban requests or cases, which have their own reviewers.
        pub moderation_users: Vec<String> = grants(),
        pub moderation_roles: Vec<String> = grants(),

        /// Whether a setting that makes Repaint act takes the Discord permission to do that
        /// yourself, such as Ban Members for a rule that bans. Only the owner and administrators
        /// can turn it off.
        pub require_editor_permissions: bool = switch(true),
    }
}

fn grants() -> Rule {
    list(id().or("Provide a Discord ID."))
        .at_most(100)
        .or_empty()
}

/// A member, as Discord describes them now.
#[derive(Clone, Copy, Debug)]
pub struct Member<'m> {
    pub user_id: &'m str,
    pub is_owner: bool,
    pub roles: &'m [String],
    /// What their roles allow in the whole server.
    pub permissions: u64,
}

impl Member<'_> {
    fn has_any(&self, permissions: u64) -> bool {
        self.permissions & permissions != 0
    }

    fn has_role(&self, roles: &[String]) -> bool {
        self.roles.iter().any(|role| roles.contains(role))
    }

    /// Whether they can delete evidence. Adding it takes no more than punishing does.
    pub fn can_manage_evidence(&self, manager_roles: &[String]) -> bool {
        self.is_owner || self.has_any(ADMINISTRATOR | MANAGE_SERVER) || self.has_role(manager_roles)
    }
}

/// What a member can do on the dashboard.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Access {
    /// Read and change settings.
    pub settings: bool,
    /// Open the moderation dashboard, as everyone with the settings can.
    pub moderation: bool,
    /// Change who has access.
    pub grants: bool,
}

impl Dashboard {
    pub fn access(&self, member: Member<'_>) -> Access {
        let grants = member.is_owner || member.has_any(ADMINISTRATOR);
        let settings = grants
            || member.has_any(MANAGE_SERVER)
            || self.users.iter().any(|user| user == member.user_id)
            || member.has_role(&self.roles);
        let moderation = settings
            || self
                .moderation_users
                .iter()
                .any(|user| user == member.user_id)
            || member.has_role(&self.moderation_roles);

        Access {
            settings,
            moderation,
            grants,
        }
    }
}
