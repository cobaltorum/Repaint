import { DetectionActionType, SignalSource } from "@repaint/database";

import { maximumTierLimit } from "../Tiers.js";
import { RISK_KIND_PREFIX, riskKind } from "./RiskKinds.js";
import type { RiskCheck } from "./RiskSettings.js";
import { flowListensTo } from "./Scoring.js";
import { DetectionFlowSchema, type DetectionConfig, type DetectionFlow } from "./Settings.js";

/**
 * The built-in Risk Analysis flow's ID.
 */
export const RISK_FLOW_ID = "risk";

/**
 * Creates the Risk Analysis flow with its starting settings: a case about each member or channel
 * that waits for a moderator. It's added when a server turns a check on, and is the server's to
 * change from then on. It opens at 60, since most checks weigh little by design: one strong check
 * is enough, or two different weaker ones.
 *
 * @returns The flow.
 */
export function createRiskFlow(): DetectionFlow {
	return DetectionFlowSchema.parse({
		id: RISK_FLOW_ID,
		name: "Risk Analysis",
		listens: { sources: [SignalSource.Risk] },
		case_subject: "member",
		threshold: 60,
		overflow: "expire_oldest",
		levels: [
			{
				min_score: 60,
				review: "manual",
				steps: [{ type: DetectionActionType.Notify }, { type: DetectionActionType.Log }]
			}
		]
	});
}

/**
 * Checks whether any running flow receives risk signals: all of them, or some of their kinds.
 *
 * @param config The server's detection settings.
 * @param flowLimit The tier's flow limit. Flows past it are paused.
 * @returns Whether one does.
 */
export function hasRunningRiskFlow(
	config: Pick<DetectionConfig, "flows">,
	flowLimit = Number.POSITIVE_INFINITY
): boolean {
	return config.flows
		.slice(0, flowLimit)
		.some(
			flow =>
				flow.enabled &&
				(flow.listens.sources.includes(SignalSource.Risk) ||
					flow.listens.kinds.some(kind => kind.startsWith(RISK_KIND_PREFIX)))
		);
}

/**
 * Turns one Risk Analysis check on or off. Turning one on adds the Risk Analysis flow unless it's
 * there already, or a running flow receives risk signals. A Risk Analysis flow the server switched
 * off stays off.
 *
 * @param config The server's detection settings.
 * @param check The check.
 * @param enabled Whether it runs.
 * @param flowLimit The tier's flow limit.
 * @returns The new settings, or null when the check needs the flow and the tier has no room for it.
 */
export function setRiskCheck<Config extends DetectionConfig>(
	config: Config,
	check: RiskCheck,
	enabled: boolean,
	flowLimit: number
): Config | null {
	const next = {
		...config,
		risk_analysis: {
			...config.risk_analysis,
			[check]: { ...config.risk_analysis[check], enabled }
		}
	};

	if (!enabled || hasRunningRiskFlow(config, flowLimit)) return next;
	if (config.flows.some(flow => flow.id === RISK_FLOW_ID)) return next;
	if (config.flows.length >= Math.min(flowLimit, maximumTierLimit("detection_flows")))
		return null;

	return { ...next, flows: [...config.flows, createRiskFlow()] };
}

/**
 * Checks whether a check's signals would reach anything: AI Auto Moderation and the check are on,
 * and a running flow listens for them. A server where they wouldn't has nothing gathered for it.
 *
 * @param config The server's detection settings.
 * @param check The check.
 * @param flowLimit The tier's flow limit.
 * @returns Whether they would.
 */
export function hearsRiskCheck(
	config: Pick<DetectionConfig, "enabled" | "flows" | "risk_analysis">,
	check: RiskCheck,
	flowLimit: number
): boolean {
	const signal = { source: SignalSource.Risk, kind: riskKind(check) };

	return (
		config.enabled &&
		config.risk_analysis[check].enabled &&
		config.flows.slice(0, flowLimit).some(flow => flow.enabled && flowListensTo(flow, signal))
	);
}
