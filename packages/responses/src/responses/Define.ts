import { CommonResponseVariableDefinitions } from "./Variables.js";

import type { ResponseDefinition, ResponseVariableDefinitions } from "./Types.js";

/**
 * Defines responses while preserving literal response keys and variable metadata.
 *
 * @param definitions The response definitions to register.
 * @returns The definitions with their literal types preserved.
 */
export function defineResponses<
	const Definitions extends Record<string, ResponseDefinition<ResponseVariableDefinitions>>
>(
	definitions: Definitions
): {
	readonly [Key in keyof Definitions]: Omit<Definitions[Key], "variables"> & {
		readonly variables: typeof CommonResponseVariableDefinitions &
			Definitions[Key]["variables"];
	};
} {
	return Object.fromEntries(
		Object.entries(definitions).map(([key, definition]) => [
			key,
			{
				...definition,
				variables: {
					...CommonResponseVariableDefinitions,
					...definition.variables
				}
			}
		])
	) as {
		readonly [Key in keyof Definitions]: Omit<Definitions[Key], "variables"> & {
			readonly variables: typeof CommonResponseVariableDefinitions &
				Definitions[Key]["variables"];
		};
	};
}
