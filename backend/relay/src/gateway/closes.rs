//! What Discord's close codes mean, for the log and the core.

/// Says why a connection closed with a code.
///
/// # Returns
///
/// A short name for the cause, and a sentence about it.
pub fn describe(code: u16) -> (&'static str, &'static str) {
    match code {
        1000 | 1001 => ("normal_close", "The connection closed normally."),
        1006 => (
            "abrupt_close",
            "The connection ended without a goodbye. Discord or the network in between dropped it.",
        ),
        4000 => (
            "discord_error",
            "Discord closed the connection because of an error on its side.",
        ),
        4001 => (
            "invalid_opcode",
            "Discord didn't know an opcode it was sent. Check the commands the core sends.",
        ),
        4002 => (
            "invalid_payload",
            "Discord couldn't read a command it was sent. Check the commands the core sends.",
        ),
        4003 => (
            "not_authenticated",
            "Discord received a command before the shard had identified itself.",
        ),
        4004 => (
            "authentication_failed",
            "Discord refused the bot's token. Check BOT_TOKEN.",
        ),
        4005 => (
            "already_authenticated",
            "Discord was sent a second identification on one connection.",
        ),
        4007 => (
            "invalid_sequence",
            "Discord can't continue the session from where it stopped.",
        ),
        4008 => (
            "gateway_rate_limit",
            "The shard sent Discord commands too quickly.",
        ),
        4009 => ("session_expired", "The session timed out."),
        4010 => (
            "invalid_shard",
            "Discord refused the shard. Check SHARD_COUNT.",
        ),
        4011 => (
            "sharding_required",
            "The bot is in too many servers for this many shards. Raise SHARD_COUNT.",
        ),
        4012 => (
            "invalid_gateway_version",
            "Discord no longer supports this version of its gateway. The relay needs an update.",
        ),
        4013 => (
            "invalid_intents",
            "Discord didn't understand the intents the relay asked for.",
        ),
        4014 => (
            "disallowed_intents",
            "Discord refused the intents the relay asked for. Check that the application has the server members and message content intents in Discord's Developer Portal, and the presence intent if GATEWAY_STATUSES is on.",
        ),
        _ => (
            "unknown_close",
            "The connection closed with a code the relay doesn't know.",
        ),
    }
}
