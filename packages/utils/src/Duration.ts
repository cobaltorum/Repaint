import ms, { type StringValue } from "ms";

/**
 * Parses a duration string into milliseconds.
 *
 * @param duration The duration string to parse, such as `7d`, `5h`, or `30m`.
 * @returns The duration in milliseconds, or null when the input is invalid.
 */
export function parseDuration(duration: string): number | null {
	const value = duration.trim();
	if (!value) return null;

	const milliseconds = /^\d+(?:\.\d+)?$/.test(value)
		? Number(value) * 1_000
		: ms(value as StringValue);

	return Number.isFinite(milliseconds) && milliseconds >= 0 ? milliseconds : null;
}

/**
 * Formats a timeout's end for Discord, a minute under its 28-day limit at most, because a clock
 * running slightly ahead of Discord's puts exactly 28 days past it and the timeout is refused.
 *
 * @param until When the timeout should end.
 * @returns The ISO timestamp to send as `communication_disabled_until`.
 */
export function timeoutUntil(until: Date): string {
	const latest = Date.now() + 28 * 24 * 60 * 60 * 1_000 - 60_000;
	return new Date(Math.min(until.getTime(), latest)).toISOString();
}
