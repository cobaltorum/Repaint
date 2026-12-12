/**
 * Moves the actions an older flow level listed into its steps, whenever a config is read. Each
 * action becomes a step, in the same order, so the level does what it did. Like the dictionary
 * migration, it never throws and leaves what it doesn't recognize alone.
 *
 * @param config The config as stored or sent, of any shape.
 * @returns The config with its levels moved, or the same value when there's nothing to move.
 */
export function migrateFlowLevels(config: unknown): unknown {
	if (!isRecord(config) || !isRecord(config.detection)) return config;

	const { flows } = config.detection;

	if (!Array.isArray(flows) || !flows.some(hasOldLevels)) return config;

	return {
		...config,
		detection: { ...config.detection, flows: flows.map(moveLevels) }
	};
}

/**
 * Checks whether a flow has a level in the older format.
 *
 * @param flow The flow, of any shape.
 * @returns Whether it has.
 */
function hasOldLevels(flow: unknown): boolean {
	return isRecord(flow) && Array.isArray(flow.levels) && flow.levels.some(isOldLevel);
}

/**
 * Moves a flow's older levels' actions into steps.
 *
 * @param flow The flow, of any shape.
 * @returns The flow with its levels moved.
 */
function moveLevels(flow: unknown): unknown {
	if (!isRecord(flow) || !Array.isArray(flow.levels)) return flow;

	return {
		...flow,
		levels: flow.levels.map(level => {
			if (!isOldLevel(level)) return level;

			const { actions, ...rest } = level;

			return { ...rest, steps: actions };
		})
	};
}

/**
 * Checks whether a level lists actions and has no steps yet.
 *
 * @param level The level, of any shape.
 * @returns Whether it does.
 */
function isOldLevel(level: unknown): level is Record<string, unknown> & { actions: unknown[] } {
	return isRecord(level) && Array.isArray(level.actions) && level.steps === undefined;
}

/**
 * Checks whether a value is a plain object.
 *
 * @param value The value.
 * @returns Whether it is.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
