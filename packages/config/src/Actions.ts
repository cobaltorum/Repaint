import { z } from "zod";

/**
 * The largest delay supported by Node.js timers, in milliseconds.
 */
export const MaximumTimerDelay = 2_147_483_647;

/**
 * A non-negative delay that can be represented by a Node.js timer, in milliseconds.
 */
export const DeletionDelaySchema = z.number().int().nonnegative().max(MaximumTimerDelay);

/**
 * The longest a Create Message action may keep its message before deleting it, in milliseconds.
 */
export const MaximumMessageDeleteDelay = 60_000;

/**
 * Action types that may appear more than once in one list, since each can send a different message.
 */
export const RepeatableActionTypes: ReadonlySet<string> = new Set(["CreateMessage", "Alert"]);

/**
 * Checks that an action list repeats only the action types that may repeat.
 *
 * @param actions The ordered actions.
 * @returns Whether every other action type appears at most once.
 */
export function hasUniqueActionTypes(actions: readonly { type: string }[]): boolean {
	const seen = new Set<string>();

	return actions.every(action => {
		if (RepeatableActionTypes.has(action.type)) return true;
		if (seen.has(action.type)) return false;

		seen.add(action.type);
		return true;
	});
}

const SnowflakePattern = /^\d{17,20}$/;

const VariableReferencePattern = /^\$\{([a-z0-9_]+)\}$/;

const SnowflakeSchema = z.string().regex(SnowflakePattern);

/**
 * Unique roles changed by a role action.
 */
export const RoleListSchema = z
	.array(SnowflakeSchema)
	.min(1)
	.max(25)
	.refine(roles => new Set(roles).size === roles.length, "Roles must be unique.");

/**
 * Unique replacement roles; an empty list removes every editable role.
 */
export const OptionalRoleListSchema = z
	.array(SnowflakeSchema)
	.max(25)
	.refine(roles => new Set(roles).size === roles.length, "Roles must be unique.");

/**
 * A Discord ID, or exactly one `${variable}` resolved to an ID when the action runs.
 */
export const IdReferenceSchema = z
	.string()
	.trim()
	.regex(/^(\d{17,20}|\$\{[a-z0-9_]+\})$/, "Provide a Discord ID or a single ${variable}.");

/**
 * Builds the shared Create Message settings.
 *
 * @param defaultChannel The channel used when none is configured; omit to require one.
 * @returns The Zod shape for the channel, reply reference, and deletion delay.
 */
export function createMessageSettings(defaultChannel?: string) {
	return {
		/**
		 * The channel receiving the message, as an ID or a channel ID variable.
		 */
		channel_id:
			defaultChannel === undefined
				? IdReferenceSchema
				: IdReferenceSchema.default(defaultChannel),

		/**
		 * The message to reply to, as an ID or a message ID variable, or null for no reply.
		 */
		reference_id: IdReferenceSchema.nullable().default(null),

		/**
		 * The delay before the sent message is deleted, in milliseconds, or null to keep it.
		 */
		delete_after_ms: z
			.number()
			.int()
			.positive()
			.max(MaximumMessageDeleteDelay)
			.nullable()
			.default(null)
	};
}

/**
 * Extracts the variable name from a `${variable}` reference.
 *
 * @param value The configured ID or variable reference.
 * @returns The variable name, or null when the value is a literal ID.
 */
export function parseVariableReference(value: string): string | null {
	return VariableReferencePattern.exec(value)?.[1] ?? null;
}

/**
 * Checks that a Create Message action only references ID variables of its context.
 *
 * @param data The action's targets, the context's variables, and the refinement to report to.
 */
export function validateMessageTargets(data: {
	action: { channel_id: string; reference_id: string | null };
	variables: Readonly<Record<string, unknown>>;
	path: (string | number)[];
	context: z.RefinementCtx;
}): void {
	const { action, variables, path, context } = data;

	const targets = [
		{ field: "channel_id", value: action.channel_id, suffix: "channel_id" },
		{ field: "reference_id", value: action.reference_id, suffix: "message_id" }
	];

	for (const target of targets) {
		if (target.value === null) continue;

		const name = parseVariableReference(target.value);
		if (name === null) continue;

		const isKnownIdVariable = Object.hasOwn(variables, name) && name.endsWith(target.suffix);
		if (isKnownIdVariable) continue;

		context.addIssue({
			code: "custom",
			message: `"\${${name}}" is not a ${target.suffix.replace("_", " ")} variable here.`,
			path: [...path, target.field]
		});
	}
}

/**
 * Resolves a configured ID or variable reference when an action runs.
 *
 * @param value The configured ID or `${variable}`, or null.
 * @param variables The runtime variables of the action's context.
 * @returns A Discord ID, or null when the value is absent or does not resolve to an ID.
 */
export function resolveIdReference(
	value: string | null,
	variables: Readonly<Record<string, unknown>>
): string | null {
	if (value === null) return null;

	const name = parseVariableReference(value);
	if (name === null) return value;

	const resolved = variables[name];
	if (resolved === null || resolved === undefined) return null;

	const id = String(resolved);
	return SnowflakePattern.test(id) ? id : null;
}
