import { DetectionActionType, SignalSource } from "@repaint/database";

import { maximumTierLimit } from "../Tiers.js";
import {
	CUSTOM_SIGNAL_KIND_PREFIX,
	DetectionFlowSchema,
	type DetectionConfig,
	type DetectionFlow
} from "./Settings.js";

/**
 * The built-in Content Analysis flow's ID. The flow is added to a server's settings when it turns
 * scanning on, and is the server's to change from then on.
 */
export const CONTENT_FLOW_ID = "content";

/**
 * Creates the Content flow with its starting settings: a case per author that waits for a
 * moderator, and a full queue that expires the oldest case.
 *
 * @returns The flow.
 */
export function createContentFlow(): DetectionFlow {
	return DetectionFlowSchema.parse({
		id: CONTENT_FLOW_ID,
		name: "Content Analysis",
		listens: { sources: [SignalSource.Content] },
		case_subject: "member",
		overflow: "expire_oldest",
		levels: [
			{
				min_score: 100,
				review: "manual",
				steps: [
					{ type: DetectionActionType.DeleteContent },
					{ type: DetectionActionType.Notify },
					{ type: DetectionActionType.Log }
				]
			}
		]
	});
}

/**
 * Checks whether a flow receives Content Analysis signals: all of them, or some of their kinds.
 *
 * @param flow The flow.
 * @returns Whether it receives content signals.
 */
function receivesContent(flow: DetectionFlow): boolean {
	return (
		flow.listens.sources.includes(SignalSource.Content) ||
		flow.listens.kinds.some(kind => kind.startsWith(CUSTOM_SIGNAL_KIND_PREFIX))
	);
}

/**
 * Checks whether any running flow receives content signals. Without one nothing is scanned, since
 * what was found would make no case.
 *
 * @param config The server's detection settings.
 * @param flowLimit The tier's flow limit. Flows past it are paused.
 * @returns Whether one does.
 */
export function hasRunningContentFlow(
	config: Pick<DetectionConfig, "flows">,
	flowLimit = Number.POSITIVE_INFINITY
): boolean {
	return config.flows.slice(0, flowLimit).some(flow => flow.enabled && receivesContent(flow));
}

/**
 * Turns Content Analysis scanning on or off. Turning it on adds the Content flow unless it's
 * there already, or a running flow receives content signals, so a server that routes them its own
 * way keeps just its flows. A Content flow the server switched off stays off. Turning scanning off
 * keeps every flow.
 *
 * @param config The server's detection settings.
 * @param enabled Whether to scan.
 * @param flowLimit The tier's flow limit.
 * @returns The new settings, or null when scanning needs the Content flow and the tier has no room
 * for it.
 */
export function setContentScanning<Config extends DetectionConfig>(
	config: Config,
	enabled: boolean,
	flowLimit: number
): Config | null {
	const next = { ...config, content_analysis: { ...config.content_analysis, enabled } };

	if (!enabled || hasRunningContentFlow(config, flowLimit)) return next;
	if (config.flows.some(flow => flow.id === CONTENT_FLOW_ID)) return next;
	if (config.flows.length >= Math.min(flowLimit, maximumTierLimit("detection_flows")))
		return null;

	return { ...next, flows: [...config.flows, createContentFlow()] };
}
