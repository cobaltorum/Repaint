/**
 * The value kinds an expression can produce or read.
 */
export type ExpressionBaseType = "string" | "number" | "boolean" | "null" | "collection" | "list";

/**
 * The statically known type of an expression or variable.
 */
export interface ExpressionType {
	/** The kind of value. */
	readonly base: ExpressionBaseType;

	/** Whether the value may be null at runtime. */
	readonly nullable: boolean;
}

/**
 * Resolves variable names to their static types while an expression compiles.
 */
export interface ExpressionScope {
	/**
	 * Finds the type of an available variable.
	 *
	 * @param name The variable name, such as `args.user.mention`.
	 * @returns The variable's type, or undefined when it is not available here.
	 */
	resolve(name: string): ExpressionType | undefined;
}

/**
 * A parsed expression node.
 */
export type ExpressionNode =
	| { readonly kind: "literal"; readonly value: string | number | boolean | null }
	| { readonly kind: "variable"; readonly name: string }
	| { readonly kind: "unary"; readonly operator: "!" | "-"; readonly operand: ExpressionNode }
	| {
			readonly kind: "binary";
			readonly operator: BinaryOperator;
			readonly left: ExpressionNode;
			readonly right: ExpressionNode;
	  }
	| {
			readonly kind: "call";
			readonly name: ExpressionFunctionName;
			readonly args: readonly ExpressionNode[];
	  };

/**
 * The binary operators, from lowest to highest precedence group.
 */
type BinaryOperator =
	"||" | "&&" | "==" | "!=" | "<" | "<=" | ">" | ">=" | "+" | "-" | "*" | "/" | "%";

/**
 * A compiled expression with its inferred result type.
 */
export interface CompiledExpression {
	/** The original source text. */
	readonly source: string;

	/** The parsed and type-checked syntax tree. */
	readonly root: ExpressionNode;

	/** The type the expression produces. */
	readonly type: ExpressionType;

	/** Every variable the expression reads. */
	readonly variables: readonly string[];
}

/**
 * Why an expression cannot be compiled.
 */
export class ExpressionError extends Error {
	/**
	 * The character offset where the problem was found.
	 */
	public readonly offset: number;

	/**
	 * Creates an expression error.
	 *
	 * @param message A description of the problem.
	 * @param offset The character offset where the problem was found.
	 */
	public constructor(message: string, offset: number) {
		super(message);
		this.name = "ExpressionError";
		this.offset = offset;
	}
}

/**
 * The longest expression accepted, in characters.
 */
export const MaximumExpressionLength = 1_024;

/**
 * The most operations one expression may contain.
 */
const MaximumExpressionNodes = 128;

/**
 * The deepest an expression may nest.
 */
const MaximumExpressionDepth = 24;

/**
 * The most items a list can hold.
 */
export const MaximumListLength = 100;

/**
 * Type shorthands used by the function table.
 */
const T = {
	string: { base: "string", nullable: false },
	number: { base: "number", nullable: false },
	boolean: { base: "boolean", nullable: false },
	null: { base: "null", nullable: true },
	nullableNumber: { base: "number", nullable: true },
	nullableString: { base: "string", nullable: true },
	list: { base: "list", nullable: false }
} as const satisfies Record<string, ExpressionType>;

/**
 * The functions an expression may call, with how each checks its arguments.
 */
const Functions = {
	lower: { arity: [1, 1], check: textTransform },
	upper: { arity: [1, 1], check: textTransform },
	trim: { arity: [1, 1], check: textTransform },
	length: {
		arity: [1, 1],
		check: (types: readonly ExpressionType[]) => {
			requireBase(
				types[0]!,
				["string", "collection", "list", "null"],
				"length() needs text or a list"
			);
			return T.number;
		}
	},
	round: { arity: [1, 1], check: numberTransform },
	floor: { arity: [1, 1], check: numberTransform },
	ceil: { arity: [1, 1], check: numberTransform },
	abs: { arity: [1, 1], check: numberTransform },
	min: { arity: [2, 16], check: numberAggregate },
	max: { arity: [2, 16], check: numberAggregate },
	coalesce: {
		arity: [2, 16],
		check: (types: readonly ExpressionType[]) => {
			const bases = new Set(types.map(type => type.base).filter(base => base !== "null"));
			if (bases.size > 1)
				throw new TypeCheckError("coalesce() values must share one type");

			const [base = "null"] = bases;
			return { base, nullable: types.at(-1)!.nullable } as ExpressionType;
		}
	},
	if: {
		arity: [3, 3],
		check: (types: readonly ExpressionType[]) => {
			const values = types.slice(1);
			const bases = new Set(values.map(type => type.base).filter(base => base !== "null"));
			if (bases.size > 1) throw new TypeCheckError("if() values must share one type");

			const [base = "null"] = bases;
			return {
				base,
				nullable: values.some(type => type.nullable || type.base === "null")
			} as ExpressionType;
		}
	},
	contains: {
		arity: [2, 2],
		check: (types: readonly ExpressionType[]) => {
			if (types[0]!.base !== "list") return textCheck(types);

			requireText(types[1]!, "contains() needs the text to find");
			return T.boolean;
		}
	},
	list: {
		arity: [0, MaximumListLength],
		check: (types: readonly ExpressionType[]) => {
			for (const type of types) requireText(type, "list() needs text or numbers");
			return T.list;
		}
	},
	split: {
		arity: [2, 2],
		check: (types: readonly ExpressionType[]) => {
			requireText(types[0]!, "split() needs text to split");
			requireText(types[1]!, "split() needs the text to split at");
			return T.list;
		}
	},
	join: {
		arity: [2, 2],
		check: (types: readonly ExpressionType[]) => {
			requireList(types[0]!, "join() needs a list of text first");
			requireText(types[1]!, "join() needs the text to put between items");
			return T.string;
		}
	},
	item: {
		arity: [2, 2],
		check: (types: readonly ExpressionType[]) => {
			requireList(types[0]!, "item() needs a list of text first");
			requireNumber(types[1]!, "item() needs a position");
			return T.nullableString;
		}
	},
	pick: {
		arity: [1, 1],
		check: (types: readonly ExpressionType[]) => {
			requireList(types[0]!, "pick() needs a list of text");
			return T.nullableString;
		}
	},
	shuffle: {
		arity: [1, 1],
		check: (types: readonly ExpressionType[]) => {
			requireList(types[0]!, "shuffle() needs a list of text");
			return T.list;
		}
	},
	append: {
		arity: [2, 2],
		check: (types: readonly ExpressionType[]) => {
			requireList(types[0]!, "append() needs a list of text first");
			requireText(types[1]!, "append() needs the text to add");
			return T.list;
		}
	},
	remove: {
		arity: [2, 2],
		check: (types: readonly ExpressionType[]) => {
			requireList(types[0]!, "remove() needs a list of text first");
			requireText(types[1]!, "remove() needs the text to remove");
			return T.list;
		}
	},
	starts_with: { arity: [2, 2], check: textCheck },
	ends_with: { arity: [2, 2], check: textCheck },
	exists: { arity: [1, 1], check: () => T.boolean },
	number: {
		arity: [1, 1],
		check: (types: readonly ExpressionType[]) => {
			requireBase(
				types[0]!,
				["string", "number", "null"],
				"number() needs text or a number"
			);
			return T.nullableNumber;
		}
	},
	text: { arity: [1, 1], check: () => T.string },
	now: { arity: [0, 0], check: () => T.number },
	random: {
		arity: [2, 2],
		check: (types: readonly ExpressionType[]) => {
			for (const type of types)
				requireNumber(type, "random() needs the lowest and highest numbers");
			return T.number;
		}
	},
	char_at: { arity: [2, 2], check: types => textWithNumbers(types, [1]) },
	substring: { arity: [2, 3], check: types => textWithNumbers(types, [1, 2]) },
	index_of: {
		arity: [2, 2],
		check: (types: readonly ExpressionType[]) => {
			for (const type of types)
				requireBase(type, ["string", "null"], "index_of() needs text");
			return T.number;
		}
	},
	replace: { arity: [3, 3], check: textOnly },
	repeat: { arity: [2, 2], check: types => textWithNumbers(types, [1]) },
	word: { arity: [2, 2], check: types => textWithNumbers(types, [1]) },
	word_count: {
		arity: [1, 1],
		check: (types: readonly ExpressionType[]) => {
			requireBase(types[0]!, ["string", "null"], "word_count() needs text");
			return T.number;
		}
	},
	set_char: {
		arity: [3, 3],
		check: (types: readonly ExpressionType[]) => {
			requireBase(types[0]!, ["string", "null"], "set_char() needs text first");
			requireNumber(types[1]!, "set_char() needs a position second");
			requireBase(types[2]!, ["string", "null"], "set_char() needs text last");
			return T.string;
		}
	},
	reveal: { arity: [2, 3], check: textOnly }
} satisfies Record<
	string,
	{
		readonly arity: readonly [number, number];
		readonly check: (types: readonly ExpressionType[]) => ExpressionType;
	}
>;

/**
 * The name of a callable expression function.
 */
export type ExpressionFunctionName = keyof typeof Functions;

/**
 * The function names, for editor suggestions.
 */
export const ExpressionFunctionNames = Object.keys(Functions) as ExpressionFunctionName[];

/**
 * A type problem found while checking an expression, before its offset is known.
 */
class TypeCheckError extends Error {}

/**
 * Parses and type-checks an expression against the variables available to it.
 *
 * @param source The expression text.
 * @param scope The variables available where the expression runs.
 * @returns The compiled expression.
 * @throws An ExpressionError describing the first problem found.
 */
export function compileExpression(source: string, scope: ExpressionScope): CompiledExpression {
	if (!source.trim()) throw new ExpressionError("Enter an expression.", 0);
	if (source.length > MaximumExpressionLength) {
		throw new ExpressionError(
			`Expressions can be at most ${MaximumExpressionLength} characters.`,
			MaximumExpressionLength
		);
	}

	const parser = new ExpressionParser(source, scope);
	const root = parser.parse();

	return { source, root, type: parser.typeOf(root), variables: [...parser.variables] };
}

/**
 * Evaluates a compiled expression.
 *
 * @param expression The compiled expression.
 * @param values The runtime values of the variables it reads.
 * @returns The expression's value.
 * @throws An Error when a division by zero occurs.
 */
export function evaluateExpression(
	expression: CompiledExpression,
	values: Readonly<Record<string, unknown>>
): unknown {
	return evaluateNode(expression.root, values);
}

/**
 * Decides whether a runtime value counts as true in a condition, matching response conditions:
 * text is true when it has non-whitespace characters.
 *
 * @param value The runtime value.
 * @returns Whether the value is truthy.
 */
export function isTruthy(value: unknown): boolean {
	if (typeof value === "string") return value.trim().length > 0;
	if (Array.isArray(value)) return value.length > 0;

	return Boolean(value);
}

/**
 * Describes a type in words for error messages and editor hints.
 *
 * @param type The type to describe.
 * @returns A short description, such as "text or empty".
 */
export function describeExpressionType(type: ExpressionType): string {
	const names: Record<ExpressionBaseType, string> = {
		string: "text",
		number: "a number",
		boolean: "true or false",
		null: "empty",
		collection: "a list",
		list: "a list of text"
	};

	return type.nullable && type.base !== "null"
		? `${names[type.base]} or empty`
		: names[type.base];
}

/**
 * Evaluates one node.
 */
function evaluateNode(node: ExpressionNode, values: Readonly<Record<string, unknown>>): unknown {
	switch (node.kind) {
		case "literal":
			return node.value;

		case "variable":
			return values[node.name] ?? null;

		case "unary": {
			const operand = evaluateNode(node.operand, values);
			return node.operator === "!" ? !isTruthy(operand) : -(operand as number);
		}

		case "binary":
			return evaluateBinary(node, values);

		case "call":
			return evaluateCall(
				node.name,
				node.args.map(arg => evaluateNode(arg, values))
			);
	}
}

/**
 * Evaluates a binary operation, short-circuiting logical operators.
 */
function evaluateBinary(
	node: Extract<ExpressionNode, { kind: "binary" }>,
	values: Readonly<Record<string, unknown>>
): unknown {
	if (node.operator === "&&")
		return (
			isTruthy(evaluateNode(node.left, values)) &&
			isTruthy(evaluateNode(node.right, values))
		);
	if (node.operator === "||")
		return (
			isTruthy(evaluateNode(node.left, values)) ||
			isTruthy(evaluateNode(node.right, values))
		);

	const left = evaluateNode(node.left, values);
	const right = evaluateNode(node.right, values);

	switch (node.operator) {
		case "==":
			return left === right;
		case "!=":
			return left !== right;
		case "<":
			return typeof left === "number" && typeof right === "number" && left < right;
		case "<=":
			return typeof left === "number" && typeof right === "number" && left <= right;
		case ">":
			return typeof left === "number" && typeof right === "number" && left > right;
		case ">=":
			return typeof left === "number" && typeof right === "number" && left >= right;
		case "+":
			return typeof left === "number" && typeof right === "number"
				? left + right
				: toText(left) + toText(right);
		case "-":
			return (left as number) - (right as number);
		case "*":
			return (left as number) * (right as number);
		case "/":
		case "%": {
			if (right === 0) throw new Error("The expression divided by zero.");

			return node.operator === "/"
				? (left as number) / (right as number)
				: (left as number) % (right as number);
		}
	}
}

/**
 * Evaluates a function call with already evaluated arguments.
 */
function evaluateCall(name: ExpressionFunctionName, args: readonly unknown[]): unknown {
	const [first, second] = args;

	switch (name) {
		case "lower":
			return first === null ? null : String(first).toLowerCase();
		case "upper":
			return first === null ? null : String(first).toUpperCase();
		case "trim":
			return first === null ? null : String(first).trim();
		case "length":
			return first === null ? 0 : (first as string | readonly unknown[]).length;
		case "round":
			return Math.round(first as number);
		case "floor":
			return Math.floor(first as number);
		case "ceil":
			return Math.ceil(first as number);
		case "abs":
			return Math.abs(first as number);
		case "min":
			return Math.min(...(args as number[]));
		case "max":
			return Math.max(...(args as number[]));
		case "coalesce":
			return args.find(arg => arg !== null && arg !== undefined) ?? null;
		case "if":
			return isTruthy(first) ? second : args[2];
		case "contains":
			if (Array.isArray(first)) return toList(first).includes(toText(second));
			return (
				typeof first === "string" &&
				typeof second === "string" &&
				first.includes(second)
			);
		case "list":
			return args.map(toText).slice(0, MaximumListLength);
		case "split": {
			const text = toText(first);
			if (!text) return [];
			const separator = toText(second);
			return (separator ? text.split(separator) : [...text]).slice(0, MaximumListLength);
		}
		case "join":
			return toList(first).join(toText(second)).slice(0, MaximumTextLength);
		case "item":
			return toList(first)[Math.floor(second as number) - 1] ?? null;
		case "pick": {
			const items = toList(first);
			return items.length ? items[Math.floor(Math.random() * items.length)]! : null;
		}
		case "shuffle": {
			const items = [...toList(first)];
			for (let index = items.length - 1; index > 0; index--) {
				const other = Math.floor(Math.random() * (index + 1));
				[items[index], items[other]] = [items[other]!, items[index]!];
			}
			return items;
		}
		case "append":
			return [...toList(first), toText(second)].slice(0, MaximumListLength);
		case "remove":
			return toList(first).filter(entry => entry !== toText(second));
		case "starts_with":
			return (
				typeof first === "string" &&
				typeof second === "string" &&
				first.startsWith(second)
			);
		case "ends_with":
			return (
				typeof first === "string" &&
				typeof second === "string" &&
				first.endsWith(second)
			);
		case "exists":
			return first !== null && first !== undefined;
		case "number": {
			if (typeof first === "number") return first;
			if (typeof first !== "string" || !first.trim()) return null;

			const parsed = Number(first);
			return Number.isFinite(parsed) ? parsed : null;
		}
		case "text":
			return toText(first);
		case "random": {
			const low = Math.ceil(Math.min(first as number, second as number));
			const high = Math.floor(Math.max(first as number, second as number));
			return low + Math.floor(Math.random() * (high - low + 1));
		}
		case "char_at":
			return [...toText(first)][(second as number) - 1] ?? "";
		case "substring": {
			const characters = [...toText(first)];
			const start = Math.max(1, Math.floor(second as number)) - 1;
			const length =
				args[2] === undefined
					? characters.length
					: Math.max(0, Math.floor(args[2] as number));
			return characters.slice(start, start + length).join("");
		}
		case "index_of": {
			const index = toText(first).indexOf(toText(second));
			return index === -1 ? 0 : Array.from(toText(first).slice(0, index)).length + 1;
		}
		case "replace":
			return toText(first).split(toText(second)).join(toText(args[2]));
		case "repeat": {
			const count = Math.max(0, Math.min(Math.floor(second as number), MaximumRepeat));
			return toText(first).repeat(count).slice(0, MaximumTextLength);
		}
		case "word":
			return toText(first).trim().split(/\s+/)[(second as number) - 1] ?? "";
		case "word_count": {
			const text = toText(first).trim();
			return text ? text.split(/\s+/).length : 0;
		}
		case "set_char": {
			const characters = [...toText(first)];
			const position = Math.floor(second as number) - 1;
			if (position >= 0 && position < characters.length)
				characters[position] = toText(args[2]);
			return characters.join("");
		}
		case "reveal": {
			const shown = new Set(toText(second).toLowerCase());
			const placeholder =
				args[2] === undefined || args[2] === null ? "_" : toText(args[2]);
			return [...toText(first)]
				.map(character =>
					/[\p{L}\p{N}]/u.test(character) && !shown.has(character.toLowerCase())
						? placeholder
						: character
				)
				.join("");
		}
		case "now":
			return Math.floor(Date.now() / 1_000);
	}
}

/**
 * Converts a value to text the way string joining does: empty values become empty text.
 */
function toText(value: unknown): string {
	return value === null || value === undefined ? "" : String(value);
}

/**
 * Reads a list of text, which may also be stored as items with a value.
 */
function toList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];

	return value.map(entry =>
		entry !== null && typeof entry === "object" && "value" in entry
			? toText((entry as { value: unknown }).value)
			: toText(entry)
	);
}

/**
 * Checks an argument is text or a number, which lists hold as text.
 */
function requireText(type: ExpressionType, message: string): void {
	requireBase(type, ["string", "number", "null"], message);
}

/**
 * Checks an argument is a list of text.
 */
function requireList(type: ExpressionType, message: string): void {
	requireBase(type, ["list"], message);
}

/**
 * The most times repeat() repeats its text.
 */
const MaximumRepeat = 100;

/**
 * The longest text a function produces.
 */
const MaximumTextLength = 2_000;

/**
 * Checks a function taking text first and numbers at the given positions.
 */
function textWithNumbers(
	types: readonly ExpressionType[],
	numbers: readonly number[]
): ExpressionType {
	types.forEach((type, index) => {
		if (numbers.includes(index)) requireNumber(type, "this function needs a number there");
		else requireBase(type, ["string", "null"], "this function needs text there");
	});

	return T.string;
}

/**
 * Checks a function taking only text.
 */
function textOnly(types: readonly ExpressionType[]): ExpressionType {
	for (const type of types) requireBase(type, ["string", "null"], "this function needs text");
	return T.string;
}

/**
 * Checks a text-to-text function's argument.
 */
function textTransform(types: readonly ExpressionType[]): ExpressionType {
	const [type] = types;
	requireBase(type!, ["string", "null"], "this function needs text");

	return { base: "string", nullable: type!.nullable };
}

/**
 * Checks a number-to-number function's argument.
 */
function numberTransform(types: readonly ExpressionType[]): ExpressionType {
	requireNumber(types[0]!, "this function needs a number");
	return T.number;
}

/**
 * Checks min() and max() arguments.
 */
function numberAggregate(types: readonly ExpressionType[]): ExpressionType {
	for (const type of types) requireNumber(type, "min() and max() need numbers");
	return T.number;
}

/**
 * Checks contains(), starts_with(), and ends_with() arguments.
 */
function textCheck(types: readonly ExpressionType[]): ExpressionType {
	for (const type of types) requireBase(type, ["string", "null"], "text checks need text");
	return T.boolean;
}

/**
 * Requires a non-nullable number, suggesting coalesce() for values that may be empty.
 */
function requireNumber(type: ExpressionType, message: string): void {
	requireBase(type, ["number"], message);

	if (type.nullable) {
		throw new TypeCheckError(
			`${message}, but this value may be empty. Use coalesce(value, 0) to give it a fallback`
		);
	}
}

/**
 * Requires one of the given base types.
 */
function requireBase(
	type: ExpressionType,
	bases: readonly ExpressionBaseType[],
	message: string
): void {
	if (!bases.includes(type.base))
		throw new TypeCheckError(`${message}, not ${describeExpressionType(type)}`);
}

/**
 * A recursive-descent parser that type-checks as it builds the tree.
 */
class ExpressionParser {
	/**
	 * Every variable read by the expression.
	 */
	public readonly variables = new Set<string>();

	/**
	 * The expression text.
	 */
	private readonly _source: string;

	/**
	 * The variables available to the expression.
	 */
	private readonly _scope: ExpressionScope;

	/**
	 * The inferred type of every node.
	 */
	private readonly _types = new WeakMap<ExpressionNode, ExpressionType>();

	/**
	 * The current read position.
	 */
	private _offset = 0;

	/**
	 * The number of nodes created so far.
	 */
	private _nodes = 0;

	/**
	 * Creates a parser for one expression.
	 *
	 * @param source The expression text.
	 * @param scope The variables available to it.
	 */
	public constructor(source: string, scope: ExpressionScope) {
		this._source = source;
		this._scope = scope;
	}

	/**
	 * Parses the whole expression.
	 *
	 * @returns The root node.
	 */
	public parse(): ExpressionNode {
		const root = this._parseBinary(0, 0);

		this._skipWhitespace();
		if (this._offset < this._source.length)
			this._fail(`Unexpected "${this._source[this._offset]}".`);

		return root;
	}

	/**
	 * Reads the inferred type of a parsed node.
	 *
	 * @param node A node created by this parser.
	 * @returns Its type.
	 */
	public typeOf(node: ExpressionNode): ExpressionType {
		return this._types.get(node)!;
	}

	/**
	 * Operator groups from lowest to highest precedence.
	 */
	private static readonly _levels: readonly (readonly BinaryOperator[])[] = [
		["||"],
		["&&"],
		["==", "!="],
		["<=", ">=", "<", ">"],
		["+", "-"],
		["*", "/", "%"]
	];

	/**
	 * Parses a left-associative chain of operators at one precedence level.
	 */
	private _parseBinary(level: number, depth: number): ExpressionNode {
		if (level === ExpressionParser._levels.length) return this._parseUnary(depth);

		let left = this._parseBinary(level + 1, depth);

		for (;;) {
			const start = this._offset;
			const operator = this._matchOperator(ExpressionParser._levels[level]!);
			if (!operator) return left;

			const right = this._parseBinary(level + 1, depth);
			left = this._node(
				{ kind: "binary", operator, left, right },
				() => this._checkBinary(operator, this.typeOf(left), this.typeOf(right)),
				start
			);
		}
	}

	/**
	 * Parses negation and unary minus.
	 */
	private _parseUnary(depth: number): ExpressionNode {
		this._checkDepth(depth);
		this._skipWhitespace();
		const start = this._offset;

		if (this._source[this._offset] === "!" && this._source[this._offset + 1] !== "=") {
			this._offset++;
			const operand = this._parseUnary(depth + 1);
			return this._node({ kind: "unary", operator: "!", operand }, () => T.boolean, start);
		}

		if (
			this._source[this._offset] === "-" &&
			!/\d/.test(this._source[this._offset + 1] ?? "")
		) {
			this._offset++;
			const operand = this._parseUnary(depth + 1);
			return this._node(
				{ kind: "unary", operator: "-", operand },
				() => {
					requireNumber(this.typeOf(operand), "Negation needs a number");
					return T.number;
				},
				start
			);
		}

		return this._parsePrimary(depth);
	}

	/**
	 * Parses a literal, variable, function call, or parenthesized expression.
	 */
	private _parsePrimary(depth: number): ExpressionNode {
		this._skipWhitespace();
		const start = this._offset;
		const character = this._source[this._offset];

		if (character === "(") {
			this._offset++;
			const inner = this._parseBinary(0, depth + 1);
			this._expect(")", "Expected a closing parenthesis.");
			return inner;
		}

		if (character === '"' || character === "'") {
			const value = this._readString(character);
			return this._node({ kind: "literal", value }, () => T.string, start);
		}

		const rest = this._source.slice(this._offset);
		const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?/.exec(rest);
		if (number) {
			this._offset += number[0].length;
			return this._node(
				{ kind: "literal", value: Number(number[0]) },
				() => T.number,
				start
			);
		}

		const name = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/.exec(rest);
		if (!name) this._fail("Expected a value, a variable, or a function call.");

		this._offset += name[0].length;

		switch (name[0]) {
			case "true":
			case "false":
				return this._node(
					{ kind: "literal", value: name[0] === "true" },
					() => T.boolean,
					start
				);
			case "null":
				return this._node({ kind: "literal", value: null }, () => T.null, start);
		}

		this._skipWhitespace();
		if (this._source[this._offset] === "(") return this._parseCall(name[0], start, depth);

		const type = this._scope.resolve(name[0]);
		if (!type) this._fail(`"${name[0]}" isn't available here.`, start);

		this.variables.add(name[0]);
		return this._node({ kind: "variable", name: name[0] }, () => type, start);
	}

	/**
	 * Parses a function call's arguments and checks them.
	 */
	private _parseCall(name: string, start: number, depth: number): ExpressionNode {
		if (!Object.hasOwn(Functions, name)) this._fail(`There is no function "${name}".`, start);

		const definition = Functions[name as ExpressionFunctionName];
		const args: ExpressionNode[] = [];

		this._offset++;
		this._skipWhitespace();

		if (this._source[this._offset] !== ")") {
			do {
				args.push(this._parseBinary(0, depth + 1));
				this._skipWhitespace();
			} while (this._source[this._offset] === "," && ++this._offset);
		}

		this._expect(")", `Expected ")" to close ${name}().`);

		const [minimum, maximum] = definition.arity;
		if (args.length < minimum || args.length > maximum) {
			const count = minimum === maximum ? `${minimum}` : `${minimum} to ${maximum}`;
			this._fail(`${name}() takes ${count} value${maximum === 1 ? "" : "s"}.`, start);
		}

		return this._node(
			{ kind: "call", name: name as ExpressionFunctionName, args },
			() => definition.check(args.map(arg => this.typeOf(arg))),
			start
		);
	}

	/**
	 * Checks a binary operation's operand types.
	 */
	private _checkBinary(
		operator: BinaryOperator,
		left: ExpressionType,
		right: ExpressionType
	): ExpressionType {
		switch (operator) {
			case "||":
			case "&&":
				return T.boolean;

			case "==":
			case "!=":
				if (left.base === "list" || right.base === "list")
					throw new TypeCheckError(
						"Lists can't be compared. Use contains() or length()"
					);
				return T.boolean;

			case "<":
			case "<=":
			case ">":
			case ">=":
				requireBase(left, ["number", "null"], "Comparisons need numbers");
				requireBase(right, ["number", "null"], "Comparisons need numbers");
				return T.boolean;

			case "+":
				if (left.base === "number" && right.base === "number") {
					requireNumber(left, "Addition needs numbers");
					requireNumber(right, "Addition needs numbers");
					return T.number;
				}

				requireBase(
					left,
					["string", "number", "boolean", "null"],
					"Joining needs values"
				);
				requireBase(
					right,
					["string", "number", "boolean", "null"],
					"Joining needs values"
				);
				return T.string;

			default:
				requireNumber(left, `"${operator}" needs numbers`);
				requireNumber(right, `"${operator}" needs numbers`);
				return T.number;
		}
	}

	/**
	 * Records a node and its type, converting type problems into positioned errors.
	 */
	private _node(
		node: ExpressionNode,
		type: () => ExpressionType,
		start: number
	): ExpressionNode {
		if (++this._nodes > MaximumExpressionNodes)
			this._fail(`Expressions can have at most ${MaximumExpressionNodes} parts.`, start);

		try {
			this._types.set(node, type());
		} catch (error) {
			if (error instanceof TypeCheckError)
				this._fail(`${capitalize(error.message)  }.`, start);
			throw error;
		}

		return node;
	}

	/**
	 * Consumes the first operator of a group that matches at the current position.
	 */
	private _matchOperator(operators: readonly BinaryOperator[]): BinaryOperator | null {
		this._skipWhitespace();

		for (const operator of operators) {
			if (!this._source.startsWith(operator, this._offset)) continue;

			// "<" must not consume the start of "<=", and "!" belongs to "!=".
			const next = this._source[this._offset + operator.length];
			if ((operator === "<" || operator === ">") && next === "=") continue;

			this._offset += operator.length;
			return operator;
		}

		return null;
	}

	/**
	 * Reads a quoted string with JSON-style escapes.
	 */
	private _readString(quote: string): string {
		const start = this._offset++;
		let value = "";

		while (this._offset < this._source.length) {
			const character = this._source[this._offset++]!;
			if (character === quote) return value;

			if (character !== "\\") {
				value += character;
				continue;
			}

			const escaped = this._source[this._offset++];
			const escapes: Record<string, string> = {
				n: "\n",
				t: "\t",
				"\\": "\\",
				'"': '"',
				"'": "'"
			};
			if (escaped === undefined || !Object.hasOwn(escapes, escaped))
				this._fail("Unknown escape in text.", this._offset - 2);

			value += escapes[escaped];
		}

		this._fail("This text is missing its closing quote.", start);
	}

	/**
	 * Requires a character at the current position.
	 */
	private _expect(character: string, message: string): void {
		this._skipWhitespace();
		if (this._source[this._offset] !== character) this._fail(message);

		this._offset++;
	}

	/**
	 * Rejects expressions nested too deeply.
	 */
	private _checkDepth(depth: number): void {
		if (depth > MaximumExpressionDepth) this._fail("This expression is nested too deeply.");
	}

	/**
	 * Skips spaces between tokens.
	 */
	private _skipWhitespace(): void {
		while (/\s/.test(this._source[this._offset] ?? "")) this._offset++;
	}

	/**
	 * Stops parsing with a positioned error.
	 */
	private _fail(message: string, offset: number = this._offset): never {
		throw new ExpressionError(message, offset);
	}
}

/**
 * Capitalizes the first letter of a message.
 */
function capitalize(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}
