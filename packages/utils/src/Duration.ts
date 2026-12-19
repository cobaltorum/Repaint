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
