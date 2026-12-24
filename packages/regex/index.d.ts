export interface PatternMatcherOptions {
	/** Whether matching ignores Unicode-aware letter casing. */
	readonly caseInsensitive?: boolean;

	/** Whether dots match line terminators. */
	readonly dotAll?: boolean;

	/** Whether anchors operate on individual lines. */
	readonly multiLine?: boolean;

	/** Whether set searches must report every matching expression. */
	readonly matchAll?: boolean;

	/** The maximum native bytes the compiled matcher may retain. */
	readonly maxMemory?: number;
}

export interface PatternMatch {
	/** The zero-based index of the configured pattern that matched. */
	readonly patternIndex: number;

	/** The UTF-8 byte offset at which the match begins. */
	readonly start: number;

	/** The UTF-8 byte offset immediately after the match. */
	readonly end: number;

	/** The exact text matched by the pattern. */
	readonly value: string;
}

/** One capture group of a match, in the order the pattern numbers them. */
export interface PatternGroup {
	readonly name?: string;

	/** What the group matched, or undefined where it took no part. */
	readonly value?: string;
}

/** A match with what each of its pattern's groups matched. */
export interface PatternCaptures {
	readonly patternIndex: number;
	readonly value: string;
	readonly groups: PatternGroup[];
}

export declare class PatternMatcher {
	/** The number of expressions compiled into this matcher. */
	readonly patternCount: number;

	/** The approximate native heap memory retained by this matcher. */
	readonly memoryUsage: number;

	/** Compiles a memory-bounded multi-pattern regular expression matcher. */
	public constructor(patterns: readonly string[], options?: PatternMatcherOptions);

	/** Checks whether at least one configured expression matches the input. */
	public isMatch(input: string): boolean;

	/** Finds one matching expression and its matched text. */
	public find(input: string): PatternMatch | null;

	/** Finds one match and what its groups matched. Plain literals have no groups. */
	public captures(input: string): PatternCaptures | null;

	/**
	 * Finds every configured expression that matches anywhere in the input.
	 *
	 * The matcher must be constructed with `matchAll` enabled.
	 */
	public matchingPatternIndices(input: string): number[];

	/**
	 * Writes every matching expression into a caller-owned bitset.
	 *
	 * @param input The input to inspect.
	 * @param output The bitset to clear and populate.
	 * @returns Whether at least one expression matched.
	 */
	public fillMatchingPatternBits(input: string, output: Uint32Array): boolean;
}

export declare class LiteralMatcher {
	/** The number of literals compiled into this matcher. */
	readonly patternCount: number;

	/** The approximate native heap memory retained by the matcher. */
	readonly memoryUsage: number;

	/** Compiles a multi-pattern literal matcher. */
	public constructor(patterns: readonly string[]);

	/** Finds one configured literal in the input. */
	public find(input: string): PatternMatch | null;

	/** Finds the first configured literal surrounded by Unicode word boundaries. */
	public findWholeWord(input: string): PatternMatch | null;

	/**
	 * Writes every matching literal into a caller-owned bitset.
	 *
	 * @param input The input to inspect.
	 * @param output The bitset to clear and populate.
	 * @returns Whether at least one literal matched.
	 */
	public fillMatchingPatternBits(input: string, output: Uint32Array): boolean;

	/**
	 * Writes every matching whole-word literal into a caller-owned bitset.
	 *
	 * @param input The input to inspect.
	 * @param output The bitset to clear and populate.
	 * @returns Whether at least one literal matched.
	 */
	public fillMatchingWholeWordPatternBits(input: string, output: Uint32Array): boolean;
}

/**
 * Validates one expression without retaining a native matcher.
 *
 * @returns The approximate native bytes required by the expression.
 */
export declare function validatePattern(pattern: string, options?: PatternMatcherOptions): number;

/**
 * Validates automod's expanded-program and NFA-memory limits using the automod engine's compiler.
 *
 * @returns The capture-free NFA memory required by the expression.
 */
export declare function validateAutomodPattern(pattern: string, caseInsensitive: boolean): number;

/** Which disguises to see through, each on its own. */
export interface DisguiseOptions {
	/** Letters from other alphabets, or styled and full-width ones, standing in for look-alikes. */
	readonly confusables: boolean;

	/** Invisible characters, and letters buried under stacked marks. */
	readonly hiddenCharacters: boolean;

	/** Digits and symbols standing in for letters. */
	readonly leetspeak: boolean;

	/** Letters split apart by spaces or punctuation. */
	readonly spacedLetters: boolean;
}

/** One reading of a text. */
export interface DisguiseReading {
	readonly text: string;

	/** Whether only whole words may match here, since removing punctuation runs words together. */
	readonly wholeWordsOnly: boolean;
}

/**
 * The other readings of a text, each of which only adds a way to match. The text as written is not
 * among them. Case and normalization are applied by the caller first.
 */
export declare function disguiseReadings(
	content: string,
	caseSensitive: boolean,
	options: DisguiseOptions
): DisguiseReading[];

/** Reads a configured word the way messages are read, never changing what it means. */
export declare function readDisguisedEntry(
	entry: string,
	caseSensitive: boolean,
	options: DisguiseOptions
): string;
