import {
	AutomodVariableDefinitions,
	CommonResponseVariableDefinitions,
	TargetMemberVariableDefinitions
} from "./responses/Variables.js";
import type { ResponseVariableValues } from "./responses/Types.js";

/**
 * Variables available to every guild-authored automod message.
 */
export const AutomodMessageVariableDefinitions = {
	...CommonResponseVariableDefinitions,
	...TargetMemberVariableDefinitions,
	...AutomodVariableDefinitions
} as const;

/**
 * Runtime variables available to a guild-authored automod message.
 */
export type AutomodMessageVariables = ResponseVariableValues<
	typeof AutomodMessageVariableDefinitions
>;

/**
 * Variables supplied by automod before common guild variables are added.
 */
export type AutomodMessageRenderVariables = Omit<
	AutomodMessageVariables,
	keyof typeof CommonResponseVariableDefinitions
>;
