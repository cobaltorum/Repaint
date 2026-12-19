import { analyzeFlow, type FlowDiagnostic, type SteppedFlow } from "./FlowAnalysis.js";

/**
 * The most flows a signal or case can be passed along.
 */
export const MAX_ROUTE_HOPS = 3;

/**
 * The parts of a flow that routing reads.
 */
export interface RoutedFlow extends SteppedFlow {
	/** The flow's ID. */
	readonly id: string;

	/** Its name. */
	readonly name: string;

	/** Whether it gathers one case per member or per signal. */
	readonly case_subject: "member" | "signal";
}

/**
 * Finds what keeps a server's flows' routes from being saved. Every route is checked as the flows
 * are saved, so none can lead nowhere, run in a circle, or split one case into several.
 *
 * @param flows The flows.
 * @returns Each problem, with its path from the list of flows.
 */
export function routeProblems(flows: readonly RoutedFlow[]): FlowDiagnostic[] {
	const byId = new Map(flows.map(flow => [flow.id, flow]));
	const problems: FlowDiagnostic[] = [];

	flows.forEach((flow, index) => {
		for (const route of analyzeFlow(flow).routes) {
			const path = [index, ...route.path, "flow"];
			const target = byId.get(route.flow);

			if (!target) problems.push({ path, message: "There's no such flow." });
			else if (target.id === flow.id)
				problems.push({ path, message: "A flow can't route to itself." });
			else if (route.place === "level" && target.case_subject !== flow.case_subject)
				problems.push({
					path,
					message: `A case can only move to a flow that gathers cases the same way, and "${target.name}" doesn't.`
				});
		}
	});

	if (problems.length) return problems;

	const lengths = new Map<string, number | null>();

	flows.forEach((flow, index) => {
		for (const route of analyzeFlow(flow).routes) {
			const path = [index, ...route.path, "flow"];
			const onwards = routeLength(byId, lengths, route.flow, new Set([flow.id]));

			if (onwards === null)
				problems.push({
					path,
					message: "Routes can't lead back to a flow they came from."
				});
			else if (onwards + 1 > MAX_ROUTE_HOPS)
				problems.push({
					path,
					message: `Routes can pass a signal along at most ${MAX_ROUTE_HOPS} times.`
				});
		}
	});

	return problems;
}

/**
 * Finds the longest chain of routes onwards from a flow.
 *
 * @param byId The flows, by ID.
 * @param lengths What's known so far, by flow.
 * @param id The flow.
 * @param seen The flows already on the chain.
 * @returns The length, or null where it comes back round.
 */
function routeLength(
	byId: ReadonlyMap<string, RoutedFlow>,
	lengths: Map<string, number | null>,
	id: string,
	seen: ReadonlySet<string>
): number | null {
	if (seen.has(id)) return null;

	const known = lengths.get(id);

	if (known !== undefined) return known;

	const flow = byId.get(id);
	let longest = 0;

	for (const route of flow ? analyzeFlow(flow).routes : []) {
		const onwards = routeLength(byId, lengths, route.flow, new Set([...seen, id]));

		if (onwards === null) return null;

		longest = Math.max(longest, onwards + 1);
	}

	lengths.set(id, longest);

	return longest;
}
