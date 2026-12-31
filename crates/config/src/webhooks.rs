//! Every webhook in a server's settings.

use crate::Guild;
use crate::logging::Webhook;

/// Lists each setting that posts somewhere, always in the same order.
macro_rules! destinations {
    ($guild:expr, $slice:ident) => {
        vec![
            $guild.message_reports.webhook.$slice(),
            $guild.ban_requests.webhook.$slice(),
            $guild.detection.alerts.webhook.$slice(),
            $guild.detection.risk_analysis.peaks.webhook.$slice(),
            $guild.infractions.media_evidence.webhook.$slice(),
            $guild.logging.automod.webhooks.$slice(),
            $guild.logging.infractions.destination.webhooks.$slice(),
            $guild.logging.evidence.destination.webhooks.$slice(),
            $guild.logging.quick_mutes.destination.webhooks.$slice(),
            $guild.logging.quick_purges.destination.webhooks.$slice(),
            $guild.logging.quick_mute_results.webhooks.$slice(),
            $guild.logging.quick_purge_results.webhooks.$slice(),
            $guild.logging.reports.webhooks.$slice(),
            $guild.logging.ban_requests.webhooks.$slice(),
            $guild.logging.ban_request_results.webhooks.$slice(),
            $guild.logging.messages.destination.webhooks.$slice(),
            $guild.logging.members.destination.webhooks.$slice(),
            $guild.logging.channels.destination.webhooks.$slice(),
            $guild.logging.join_protection.webhooks.$slice(),
            $guild.logging.name_filter.webhooks.$slice(),
            $guild.logging.detection.webhooks.$slice(),
            $guild.logging.roles.destination.webhooks.$slice(),
        ]
    };
}

impl Guild {
    /// The webhooks of each setting that posts somewhere. The order is always the same, so two
    /// servers' lists can be compared by position.
    pub fn destinations(&self) -> Vec<&[Webhook]> {
        destinations!(self, as_slice)
    }

    /// The same, to fill in or hide their URLs.
    pub fn destinations_mut(&mut self) -> Vec<&mut [Webhook]> {
        destinations!(self, as_mut_slice)
    }
}
