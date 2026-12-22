import limits from "./reference/limits.json";

/** The units shown beside a limit. The others are in its name. */
const TIMES = new Set(["days", "hours", "minutes"]);

export const LIMIT_KEYS: readonly string[] = limits.map(limit => limit.key);

/**
 * Finds a plan limit.
 *
 * @param key The limit's key.
 * @returns Its name, and its value on Swatch and Paintbrush as text.
 */
export function planLimit(key: string) {
	const limit = limits.find(entry => entry.key === key);
	if (!limit) throw new Error(`There's no plan limit called ${key}.`);

	return {
		label: limit.label,
		values: limit.values.map(value =>
			TIMES.has(limit.unit) && value !== "No limit" ? `${value} ${limit.unit}` : value
		)
	};
}
