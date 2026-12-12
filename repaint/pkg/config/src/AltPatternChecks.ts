import { validateRegex } from "@repaint/utils";

import type { AltPattern } from "./detection/AltPatterns.js";

/**
 * Finds the first alt pattern the regex engine can't run.
 *
 * @param patterns The server's alt patterns.
 * @returns What's wrong with it, or null when all can run.
 */
export function findAltPatternProblem(
	patterns: readonly Pick<AltPattern, "name" | "pattern">[]
): string | null {
	for (const { name, pattern } of patterns)
		try {
			validateRegex(pattern);
		} catch {
			return `The alt pattern "${name}" isn't a regular expression Repaint can run. Look-arounds and backreferences aren't supported, and very large expressions are refused.`;
		}

	return null;
}
