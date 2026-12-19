import { z } from "zod";

import {
	compileExpression,
	evaluateExpression,
	ExpressionError,
	isTruthy,
	MaximumExpressionLength,
	type CompiledExpression
} from "../custom-commands/Expressions.js";
import { expressionScope } from "./FlowAnalysis.js";
import { SCAN_VARIABLE_DEFINITIONS } from "./Variables.js";

/**
 * Whether to ask: yes, no by the server's condition, or Repaint can't tell.
 */
export type ScanConditionAnswer = "yes" | "no" | "unknown";

/**
 * The most compiled conditions kept.
 */
const MAX_COMPILED = 2_000;

/**
 * Each condition compiled, or null where it doesn't compile.
 */
const COMPILED = new Map<string, CompiledExpression | null>();

/**
 * A scan condition as it's saved: what must hold for a custom signal, Filter bypass, or media to
 * be checked. It reads only who wrote a message and where, before anything is sent. Empty always
 * asks.
 */
export const ScanConditionSchema = z
	.string()
	.trim()
	.max(MaximumExpressionLength)
	.superRefine((source, context) => {
		if (!source) return;

		try {
			compileCondition(source);
		} catch (error) {
			if (!(error instanceof ExpressionError)) throw error;

			context.addIssue({ code: "custom", message: error.message });
		}
	})
	.default("");

/**
 * The parts of Content Analysis that scan conditions are set on.
 */
export interface ConditionedScanning {
	/** When media is read. */
	readonly media_when: string;

	/** Filter bypass, and when it's asked. */
	readonly filter_bypass: { readonly enabled: boolean; readonly ask_when: string };

	/** The custom signals, and when each is asked. */
	readonly custom_signals: readonly {
		readonly enabled: boolean;
		readonly ask_when: string;
	}[];
}

/**
 * Answers a scan condition.
 *
 * @param source The condition. Empty always asks.
 * @param values What's known about the author and channel.
 * @returns Whether to ask.
 */
export function answerScanCondition(
	source: string,
	values: Readonly<Record<string, unknown>>
): ScanConditionAnswer {
	if (!source) return "yes";

	const expression = compiledCondition(source);

	if (!expression || expression.variables.some(name => !Object.hasOwn(values, name)))
		return "unknown";

	try {
		return isTruthy(evaluateExpression(expression, values)) ? "yes" : "no";
	} catch {
		return "unknown";
	}
}

/**
 * Lists what scan conditions read.
 *
 * @param sources The conditions.
 * @returns The variables any of them reads.
 */
export function scanConditionReads(sources: readonly string[]): Set<string> {
	return new Set(
		sources.flatMap(source => (source ? (compiledCondition(source)?.variables ?? []) : []))
	);
}

/**
 * Lists the scan conditions in force.
 *
 * @param scanning The server's Content Analysis settings.
 * @returns The conditions of whatever is switched on.
 */
export function scanConditions(scanning: ConditionedScanning): string[] {
	return [
		scanning.media_when,
		...(scanning.filter_bypass.enabled ? [scanning.filter_bypass.ask_when] : []),
		...scanning.custom_signals.filter(signal => signal.enabled).map(signal => signal.ask_when)
	].filter(Boolean);
}

/**
 * Checks whether any scan condition is in force, which leaves some messages partly unchecked.
 *
 * @param scanning The server's Content Analysis settings.
 * @returns Whether one is.
 */
export function hasScanConditions(scanning: ConditionedScanning): boolean {
	return scanConditions(scanning).length > 0;
}

/**
 * Compiles a scan condition.
 *
 * @param source The condition.
 * @returns It compiled.
 * @throws ExpressionError when it doesn't compile.
 */
function compileCondition(source: string): CompiledExpression {
	return compileExpression(
		source,
		expressionScope(new Map(Object.entries(SCAN_VARIABLE_DEFINITIONS)))
	);
}

/**
 * Gets a scan condition compiled, compiling it once.
 *
 * @param source The condition.
 * @returns It compiled, or null where it doesn't compile.
 */
function compiledCondition(source: string): CompiledExpression | null {
	const known = COMPILED.get(source);

	if (known !== undefined) return known;

	let compiled: CompiledExpression | null;

	try {
		compiled = compileCondition(source);
	} catch (error) {
		if (!(error instanceof ExpressionError)) throw error;
		compiled = null;
	}

	if (COMPILED.size >= MAX_COMPILED) COMPILED.clear();
	COMPILED.set(source, compiled);

	return compiled;
}
