import {
	PatternMatcher,
	type PatternCaptures,
	type PatternMatch,
	type PatternMatcherOptions,
	validatePattern,
	validateAutomodPattern
} from "@repaint/regex";

export {
	disguiseReadings,
	readDisguisedEntry,
	type DisguiseOptions,
	type DisguiseReading
} from "@repaint/regex";

/** The largest compiled native program accepted for one user expression. */
const MaximumPatternMemory = 256 * 1024;

/** The largest compiled native program retained in one grouped matcher shard. */
const MaximumMatcherMemory = 1024 * 1024;

/** The largest expression count attempted in one native matcher. */
const MaximumPatternsPerMatcher = 512;

/** Options controlling safe regular-expression compilation. */
export interface CompileRegexOptions {
	/** Whether matching should ignore letter casing. */
	readonly caseInsensitive?: boolean;

	/** Whether a dot should match line terminators. */
	readonly dotAll?: boolean;

	/** Whether anchors should operate on individual lines. */
	readonly multiLine?: boolean;

	/** Whether set searches must report every matching expression. */
	readonly matchAll?: boolean;
}

/** A match returned by a compiled expression set. */
export interface CompiledRegexMatch extends PatternMatch {
	/** The configured expression that produced the match. */
	readonly pattern: string;
}

export class CompiledRegex {
	/** The original expression source. */
	public readonly source: string;

	/** The native matcher containing the expression. */
	private readonly _matcher: PatternMatcher;

	/**
	 * Constructs a compiled expression.
	 *
	 * @param source The expression source.
	 * @param options The matching behavior to enable.
	 */
	public constructor(source: string, options: CompileRegexOptions = {}) {
		this.source = source;
		this._matcher = new PatternMatcher([source], {
			...options,
			maxMemory: MaximumPatternMemory
		});
	}

	/**
	 * Checks whether the expression matches an input.
	 *
	 * @param input The input to inspect.
	 * @returns Whether the expression matched.
	 */
	public test(input: string): boolean {
		return this._matcher.isMatch(input);
	}

	/**
	 * Finds the first match and what each of its groups matched.
	 *
	 * @param input The input to inspect.
	 * @returns The match, or null.
	 */
	public captures(input: string): PatternCaptures | null {
		return this._matcher.captures(input);
	}

	/** The approximate native heap memory retained by the expression. */
	public get memoryUsage(): number {
		return this._matcher.memoryUsage;
	}
}

export class CompiledRegexSet {
	/** The expressions in their configured order. */
	public readonly patterns: readonly string[];

	/** The native matcher shards and their expression offsets. */
	private readonly _matchers: readonly CompiledRegexMatcher[];

	/** Whether the native matchers report every matching expression. */
	private readonly _matchesAll: boolean;

	/**
	 * Constructs a compiled expression set.
	 *
	 * @param patterns The expressions to compile together.
	 * @param options The matching behavior to enable.
	 */
	public constructor(patterns: readonly string[], options: CompileRegexOptions = {}) {
		this.patterns = patterns;
		this._matchesAll = options.matchAll ?? false;
		this._matchers = compilePatternMatchers(patterns, options);
	}

	/**
	 * Checks whether any expression matches an input.
	 *
	 * @param input The input to inspect.
	 * @returns Whether at least one expression matched.
	 */
	public test(input: string): boolean {
		return this._matchers.some(({ matcher }) => matcher.isMatch(input));
	}

	/**
	 * Finds one matching expression and its matched text.
	 *
	 * @param input The input to inspect.
	 * @returns The matching expression information, or null.
	 */
	public find(input: string): CompiledRegexMatch | null {
		for (const { matcher, offset } of this._matchers) {
			const match = matcher.find(input);
			if (!match) continue;

			const patternIndex = offset + match.patternIndex;

			return {
				...match,
				patternIndex,
				pattern: this.patterns[patternIndex]!
			};
		}

		return null;
	}

	/**
	 * Finds every expression that matches an input.
	 *
	 * @param input The input to inspect.
	 * @returns The matching expression indexes in ascending order.
	 * @throws When the expression set was not compiled with `matchAll`.
	 */
	public matchingPatternIndices(input: string): readonly number[] {
		if (!this._matchesAll) {
			throw new Error("The expression set was not compiled to report all matches.");
		}

		const matches: number[] = [];

		for (const { matcher, offset } of this._matchers) {
			for (const index of matcher.matchingPatternIndices(input)) {
				matches.push(offset + index);
			}
		}

		return matches;
	}

	/**
	 * Writes every matching expression into a caller-owned bitset.
	 *
	 * @param input The input to inspect.
	 * @param output The bitset to clear and populate.
	 * @returns Whether at least one expression matched.
	 */
	public fillMatchingPatternBits(input: string, output: Uint32Array): boolean {
		if (!this._matchesAll) {
			throw new Error("The expression set was not compiled to report all matches.");
		}

		const requiredWords = Math.ceil(this.patterns.length / 32);

		if (output.length < requiredWords) {
			throw new RangeError(`The output bitset requires at least ${requiredWords} words.`);
		}

		if (this._matchers.length === 1) {
			return this._matchers[0]!.matcher.fillMatchingPatternBits(input, output);
		}

		output.fill(0);
		let matched = false;

		for (const shard of this._matchers) {
			if (!shard.matcher.fillMatchingPatternBits(input, shard.bits)) continue;

			matched = true;
			mergePatternBits(output, shard.bits, shard.offset);
		}

		return matched;
	}

	/** The approximate native heap memory retained by the expression set. */
	public get memoryUsage(): number {
		let memory = 0;

		for (const { matcher } of this._matchers) memory += matcher.memoryUsage;

		return memory;
	}
}

/** One native expression-set shard and its global pattern offset. */
interface CompiledRegexMatcher {
	/** The first expression index represented by the matcher. */
	readonly offset: number;

	/** The native multi-pattern matcher. */
	readonly matcher: PatternMatcher;

	/** Reusable output storage for the native matcher. */
	readonly bits: Uint32Array;
}

/**
 * Compiles one pattern with Repaint's memory-bounded Rust regex engine.
 *
 * @param pattern The regular-expression source to compile.
 * @param options The matching behavior to enable.
 * @returns The compiled safe expression.
 * @throws When the pattern is invalid, unsupported, or exceeds native memory limits.
 */
export function compileRegex(pattern: string, options: CompileRegexOptions = {}): CompiledRegex {
	return new CompiledRegex(pattern, options);
}

/**
 * Compiles multiple patterns into one memory-bounded native matcher.
 *
 * @param patterns The regular-expression sources to compile together.
 * @param options The matching behavior to enable.
 * @returns The compiled multi-pattern matcher.
 * @throws When a pattern is invalid, unsupported, or exceeds native memory limits.
 */
export function compileRegexSet(
	patterns: readonly string[],
	options: CompileRegexOptions = {}
): CompiledRegexSet {
	return new CompiledRegexSet(patterns, options);
}

/**
 * Validates one pattern without retaining a native matcher.
 *
 * @param pattern The regular-expression source to validate.
 * @param options The matching behavior to enable.
 * @returns The approximate native bytes required by the expression.
 * @throws When the pattern is invalid, unsupported, or exceeds native memory limits.
 */
export function validateRegex(pattern: string, options: CompileRegexOptions = {}): number {
	return validatePattern(pattern, {
		...options,
		maxMemory: MaximumPatternMemory
	});
}

/**
 * Validates an automod expression against the automod engine's bounded execution policy.
 *
 * @param pattern The expression to validate.
 * @param options Whether matching ignores letter casing.
 * @returns The compiled capture-free NFA memory.
 * @throws When syntax, expanded complexity, or program memory exceeds automod's limits.
 */
export function validateAutomodRegex(
	pattern: string,
	options: Pick<CompileRegexOptions, "caseInsensitive"> = {}
): number {
	return validateAutomodPattern(pattern, options.caseInsensitive ?? false);
}

export type { PatternMatcherOptions };

/**
 * Compiles expressions into the fewest native matchers accepted by the configured memory limits.
 *
 * @param patterns The expressions to compile.
 * @param options The matching behavior to enable.
 * @param offset The first global expression index.
 * @returns The compiled matcher shards.
 */
function compilePatternMatchers(
	patterns: readonly string[],
	options: CompileRegexOptions,
	offset = 0
): CompiledRegexMatcher[] {
	if (patterns.length > MaximumPatternsPerMatcher) {
		const matchers: CompiledRegexMatcher[] = [];

		for (let index = 0; index < patterns.length; index += MaximumPatternsPerMatcher) {
			matchers.push(
				...compilePatternMatchers(
					patterns.slice(index, index + MaximumPatternsPerMatcher),
					options,
					offset + index
				)
			);
		}

		return matchers;
	}

	try {
		const matcher = new PatternMatcher(patterns, {
			...options,
			maxMemory: MaximumMatcherMemory
		});

		return [
			{
				offset,
				matcher,
				bits: new Uint32Array(Math.ceil(patterns.length / 32))
			}
		];
	} catch (error) {
		if (patterns.length <= 1) throw error;
	}

	const midpoint = Math.ceil(patterns.length / 2);

	return [
		...compilePatternMatchers(patterns.slice(0, midpoint), options, offset),
		...compilePatternMatchers(patterns.slice(midpoint), options, offset + midpoint)
	];
}

/**
 * Merges a shard-local pattern bitset into a global pattern bitset.
 *
 * @param output The global output bitset.
 * @param shard The shard-local bitset.
 * @param offset The shard's first global pattern index.
 */
function mergePatternBits(output: Uint32Array, shard: Uint32Array, offset: number): void {
	const wordOffset = offset >>> 5;
	const shift = offset & 31;

	for (let index = 0; index < shard.length; index++) {
		const word = shard[index]!;
		if (word === 0) continue;

		output[wordOffset + index]! |= word << shift;

		if (shift && wordOffset + index + 1 < output.length) {
			output[wordOffset + index + 1]! |= word >>> (32 - shift);
		}
	}
}
