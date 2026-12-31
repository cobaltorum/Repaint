//! Channel locks and server lockdowns.

use crate::rules::{choices, ids, list, settings, switch};

settings! {
    pub struct Lockdown {
        /// What each locked role can't do.
        pub denied_permissions: Vec<LockPermission> = list(LockPermission::rule())
            .at_least(1)
            .or("Choose at least one permission to deny.")
            .default([
                LockPermission::SendMessages,
                LockPermission::SendMessagesInThreads,
                LockPermission::CreatePublicThreads,
                LockPermission::CreatePrivateThreads,
                LockPermission::AddReactions,
            ]),

        /// With none, only @everyone is locked.
        pub locked_roles: Vec<String> = ids().at_most(25).or_empty(),

        /// The channels a lockdown locks.
        pub lockdown_channels: Vec<String> = ids().at_most(250).or_empty(),

        pub enforce_reason: bool = switch(false),
    }
}

choices! {
    /// A channel permission a lock can take, by Discord's name for it.
    pub enum LockPermission {
        SendMessages,
        SendMessagesInThreads,
        CreatePublicThreads,
        CreatePrivateThreads,
        AddReactions,
        AttachFiles,
        EmbedLinks,
        UseExternalEmojis,
        UseExternalStickers,
        SendVoiceMessages,
        SendPolls,
        UseApplicationCommands,
        Connect,
        Speak,
        Stream,
        ViewChannel,
    }
}
