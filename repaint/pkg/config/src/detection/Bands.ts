import type { DetectionFlow } from "./Settings.js";

/**
 * Gets a score's alert band. Band 1 starts at the threshold, and each further band is one band
 * width higher, so a stream of small signals doesn't alert every time.
 *
 * @param score The score.
 * @param flow The flow's threshold and band width.
 * @returns The band, or 0 below the threshold.
 */
export function alertBand(
	score: number,
	flow: Pick<DetectionFlow, "threshold" | "band_width">
): number {
	if (score < flow.threshold) return 0;

	return 1 + Math.floor((score - flow.threshold) / flow.band_width);
}
