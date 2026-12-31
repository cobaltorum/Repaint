//! Which parts of members' profiles are read.

use crate::rules::{int, settings, switch};

settings! {
    pub struct AccountContent {
        pub surfaces: AccountSurfaces = AccountSurfaces::rule().filled(),
        /// The most of the scans and the queue that profiles take, in percent.
        pub scan_share_percent: i64 = int().between(1, 50).default(25),
        /// How long a name stays in a member's history.
        pub history_days: i64 = int().between(1, 365).default(90),
        /// Whether an identical image seen again within the hour reuses its answer.
        pub reuse_images: bool = switch(false),
    }

    pub struct AccountSurfaces {
        pub username: bool = switch(false),
        pub display_name: bool = switch(false),
        pub nickname: bool = switch(false),
        pub avatar: bool = switch(false),
        pub server_avatar: bool = switch(false),
        /// Covers a member's own decoration and their server one.
        pub avatar_decoration: bool = switch(false),
        pub banner: bool = switch(false),
        pub server_banner: bool = switch(false),
        pub server_tag: bool = switch(false),
        pub custom_status: bool = switch(false),
    }
}
