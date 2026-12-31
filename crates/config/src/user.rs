//! What members set for themselves, in every server.

use crate::highlights::HighlightNotification;
use crate::rules::settings;

settings! {
    pub struct User {
        pub highlights: UserHighlights = UserHighlights::rule().filled(),
    }

    pub struct UserHighlights {
        pub notification: Option<HighlightNotification> = HighlightNotification::rule().or_null(),
    }
}
