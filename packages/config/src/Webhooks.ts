import type { LogWebhook } from "./Logging.js";

/** A setting with one channel, such as where reports are reviewed. */
interface SingleDestination {
	webhook: LogWebhook | null;
}

/** A setting with any number of channels, such as a kind of log. */
interface SharedDestination {
	webhooks: readonly LogWebhook[];
}

/**
 * Returns managed webhook destinations in the same order for provisioning and cleanup.
 *
 * @param config The complete guild configuration.
 * @returns Mutable destinations belonging to the supplied configuration.
 */
export function getWebhookDestinations(config: {
	message_reports: SingleDestination;
	ban_requests: SingleDestination;
	detection: { alerts: SingleDestination; risk_analysis: { peaks: SingleDestination } };
	infractions: { media_evidence: SingleDestination };
	logging: Record<string, SharedDestination>;
}): (SingleDestination | SharedDestination)[] {
	return [
		config.message_reports,
		config.ban_requests,
		config.detection.alerts,
		config.detection.risk_analysis.peaks,
		config.infractions.media_evidence,
		...Object.values(config.logging)
	];
}

/**
 * Returns the webhooks a destination posts through.
 *
 * @param destination The destination.
 * @returns Its webhooks, none when it's off.
 */
export function webhooksOf(
	destination: SingleDestination | SharedDestination
): readonly LogWebhook[] {
	if ("webhooks" in destination) return destination.webhooks;

	return destination.webhook ? [destination.webhook] : [];
}
