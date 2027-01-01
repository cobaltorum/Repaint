import { checkGuild, checkUser, listFields } from "@repaint/rules/server";

import type { ConfigCheck, ConfigPaths } from "@/lib/Query";

let cached: ConfigPaths | null = null;

/**
 * Lists every path inside each column that holds settings. Worked out once.
 *
 * @returns The paths, by column.
 */
export function configPaths(): ConfigPaths {
	return (cached ??= {
		"Config.data": listFields("guild"),
		"UserConfig.data": listFields("user")
	});
}

/**
 * Checks settings against the rules they follow before they're written.
 */
export const checkConfig: ConfigCheck = (table, column, value) => {
	const rules = { "Config.data": checkGuild, "UserConfig.data": checkUser } as Partial<
		Record<string, typeof checkGuild | typeof checkUser>
	>;
	const checked = rules[`${table}.${column}`]?.(value);
	if (!checked || "value" in checked) return null;

	const issue = checked.issues[0];
	return `${column} doesn't follow the config's schema: ${issue?.path.join(".") || "the whole config"}: ${issue?.message}`;
};
