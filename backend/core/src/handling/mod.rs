//! How commands, buttons and events reach the code that handles them, and how what it answers is
//! sent.

mod access;
mod arguments;
mod command;
mod component;
mod failure;
mod interaction;
mod message;
mod pages;
mod prompts;
mod queries;
mod registration;
mod replier;
mod reply;
mod run_interaction;
mod run_message;
#[cfg(test)]
mod tests;
mod usage;

pub use access::{ChannelRefusal, CommandAccess};
pub use arguments::{Arguments, parse_channel_id, parse_role_id, parse_user_id};
pub use command::{AnyCommand, Command, Flag, find_command};
pub use component::{Component, CustomId, run_component};
pub use failure::{Failure, Place};
pub use interaction::{Interaction, InteractionKind};
pub use message::IncomingMessage;
pub use pages::{page_rows, turned_page};
pub use prompts::{Asker, Prompts, confirm_row};
pub use registration::Registration;
pub use replier::Replier;
pub use reply::Reply;
pub use run_interaction::{delete_reply_later, hide, run_interaction, suggest};
pub use run_message::run_message;
pub use usage::{message_prefix, running_usage, usage};
