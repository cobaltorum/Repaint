import type { RawGuildConfig } from "./Schema.js";

type WebhookDestination = Pick<RawGuildConfig["logging"]["messages"], "webhook">;

/**
 * Returns managed webhook destinations in the same order for provisioning and cleanup.
 *
 * @param config The complete guild configuration.
 * @returns Mutable destinations belonging to the supplied configuration.
 */
export function getWebhookDestinations(config: {
	message_reports: WebhookDestination;
	ban_requests: WebhookDestination;
	detection: { alerts: WebhookDestination; risk_analysis: { peaks: WebhookDestination } };
	infractions: { media_evidence: WebhookDestination };
	logging: Record<string, WebhookDestination>;
}): WebhookDestination[] {
	return [
		config.message_reports,
		config.ban_requests,
		config.detection.alerts,
		config.detection.risk_analysis.peaks,
		config.infractions.media_evidence,
		...Object.values(config.logging)
	];
}
