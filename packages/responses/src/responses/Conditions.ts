import { ResponseTemplateCompilationError } from "./Errors.js";

import type {
	ResponseConditionOperator,
	ResponseTemplatePrimitive,
	ResponseVariableDefinition
} from "./Types.js";

interface ConditionResolver {
	/**
	 * Resolves a declared variable to a root or collection-local slot.
	 */
	get(name: string): number | undefined;

	/**
	 * Reads the metadata associated with a resolved slot.
	 */
	getDefinition(index: number): ResponseVariableDefinition;
}

interface Operand {
	/**
	 * Whether the operand stores a literal value or a resolved variable slot.
	 */
	readonly kind: "literal" | "variable";
	/**
	 * The literal value, or the numeric slot when kind is variable.
	 */
	readonly value: ResponseTemplatePrimitive;
	/**
	 * The declared primitive type used for comparison validation.
	 */
	readonly type: "boolean" | "number" | "string" | "null";
}

/**
 * A bounded render plan containing resolved slots and primitive literals.
 */
export type CompiledCondition =
	| { readonly kind: "value"; readonly operand: Operand }
	| { readonly kind: "not"; readonly condition: CompiledCondition }
	| { readonly kind: "all" | "any"; readonly conditions: readonly CompiledCondition[] }
	| {
			readonly kind: "compare";
			readonly operator: ResponseConditionOperator;
			readonly left: Operand;
			readonly right: Operand;
	  };

const MAX_CONDITION_LENGTH = 2048;
const MAX_CONDITION_NODES = 128;
const MAX_CONDITION_DEPTH = 16;
const CONDITION_OPERATORS = new Set([
	"eq",
	"ne",
	"lt",
	"lte",
	"gt",
	"gte",
	"contains",
	"starts_with",
	"ends_with"
]);

export default class ResponseConditions {
	/**
	 * Validates a condition and resolves its variables once, before rendering.
	 * Expressions never execute JavaScript or access arbitrary object properties.
	 *
	 * @param data - The expression or structured condition, variable resolver, and template path.
	 * @returns A reusable condition plan containing resolved variable slots.
	 * @throws ResponseTemplateCompilationError - If syntax, types, or complexity limits are invalid.
	 */
	public static compile(data: {
		condition: unknown;
		resolver: ConditionResolver;
		path: readonly (number | string)[];
	}): CompiledCondition {
		return new ConditionParser(data).compile(data.condition);
	}

	/**
	 * Evaluates a compiled condition with short-circuiting and strict primitive comparisons.
	 * Null text and numeric operands never satisfy ordering or text checks.
	 *
	 * @param data - The compiled condition and current root and collection-item values.
	 * @returns Whether the condition selects the true branch.
	 */
	public static evaluate(data: {
		condition: CompiledCondition;
		slots: readonly unknown[];
		localSlots?: readonly unknown[];
	}): boolean {
		return this._evaluate(data.condition, data.slots, data.localSlots);
	}

	/**
	 * Evaluates child conditions without allocating a new context for each operation.
	 */
	private static _evaluate(
		condition: CompiledCondition,
		slots: readonly unknown[],
		localSlots?: readonly unknown[]
	): boolean {
		switch (condition.kind) {
			case "value": {
				const value = this._resolveOperandValue(condition.operand, slots, localSlots);
				return typeof value === "string" ? value.trim().length > 0 : Boolean(value);
			}

			case "not":
				return !this._evaluate(condition.condition, slots, localSlots);

			case "all":
				for (const child of condition.conditions) {
					if (!this._evaluate(child, slots, localSlots)) return false;
				}
				return true;

			case "any":
				for (const child of condition.conditions) {
					if (this._evaluate(child, slots, localSlots)) return true;
				}
				return false;

			case "compare": {
				const left = this._resolveOperandValue(condition.left, slots, localSlots);
				const right = this._resolveOperandValue(condition.right, slots, localSlots);

				switch (condition.operator) {
					case "eq":
						return left === right;
					case "ne":
						return left !== right;
					case "lt":
						return (
							typeof left === "number" &&
							typeof right === "number" &&
							left < right
						);
					case "lte":
						return (
							typeof left === "number" &&
							typeof right === "number" &&
							left <= right
						);
					case "gt":
						return (
							typeof left === "number" &&
							typeof right === "number" &&
							left > right
						);
					case "gte":
						return (
							typeof left === "number" &&
							typeof right === "number" &&
							left >= right
						);
					case "contains":
						return (
							typeof left === "string" &&
							typeof right === "string" &&
							left.includes(right)
						);
					case "starts_with":
						return (
							typeof left === "string" &&
							typeof right === "string" &&
							left.startsWith(right)
						);
					case "ends_with":
						return (
							typeof left === "string" &&
							typeof right === "string" &&
							left.endsWith(right)
						);
				}
			}
		}
	}

	/**
	 * Finds the end of an inline condition while respecting quoted delimiters and escapes.
	 *
	 * @param source - The complete template string.
	 * @param start - The offset immediately after the opening if token.
	 * @returns The closing delimiter offset, or -1 when missing or beyond the length limit.
	 */
	public static inlineEnd(source: string, start: number): number {
		let quote = "";

		for (
			let index = start;
			index < source.length && index - start <= MAX_CONDITION_LENGTH;
			index++
		) {
			const character = source[index]!;

			if (quote) {
				if (character === "\\") {
					index++;
				} else if (character === quote) quote = "";
			} else if (character === '"' || character === "'") {
				quote = character;
			} else if (character === "}" && source[index + 1] === "}") {
				return index;
			}
		}

		return -1;
	}

	/**
	 * Reads a literal or a root/local variable slot without traversing runtime objects.
	 */
	private static _resolveOperandValue(
		operand: Operand,
		slots: readonly unknown[],
		localSlots?: readonly unknown[]
	): unknown {
		if (operand.kind === "literal") return operand.value;

		const index = operand.value as number;
		return index < 0 ? localSlots?.[-index - 1] : slots[index];
	}
}

class ConditionParser {
	private readonly _resolver: ConditionResolver;
	private readonly _path: readonly (number | string)[];
	private _nodes = 0;
	private _source = "";
	private _offset = 0;

	/**
	 * Reuses repeated expressions only within this compilation and variable scope.
	 * Operation counts and nesting checks still apply to every occurrence.
	 */
	private _expressionCache?: Map<
		string,
		{
			condition: CompiledCondition;
			operations: number;
			depth: number;
		}
	>;

	/**
	 * Creates isolated parser state for one condition and its diagnostic path.
	 */
	public constructor(data: { resolver: ConditionResolver; path: readonly (number | string)[] }) {
		this._resolver = data.resolver;
		this._path = data.path;
	}

	/**
	 * Compiles either an expression string or a bounded structured condition tree.
	 *
	 * @param value - The textual expression or structured condition.
	 * @param depth - The number of enclosing condition groups.
	 * @returns The validated condition plan.
	 * @throws ResponseTemplateCompilationError - If the condition cannot be compiled safely.
	 */
	public compile(value: unknown, depth = 0): CompiledCondition {
		this._validateDepth(depth);

		if (typeof value === "string") {
			if (!value.trim() || value.length > MAX_CONDITION_LENGTH) {
				this._throwError(
					`Conditions must contain 1–${MAX_CONDITION_LENGTH} characters.`
				);
			}

			const cached = this._expressionCache?.get(value);
			if (cached && cached.depth === depth) {
				this._nodes += cached.operations;
				if (this._nodes > MAX_CONDITION_NODES) {
					this._throwError(
						`Conditions cannot exceed ${MAX_CONDITION_NODES} operations.`
					);
				}

				return cached.condition;
			}

			const previousOperations = this._nodes;
			const condition = this._compileExpression(value, depth);
			this._expressionCache?.set(value, {
				condition,
				operations: this._nodes - previousOperations,
				depth
			});

			return condition;
		}

		if (!value || typeof value !== "object" || Array.isArray(value)) {
			this._throwError("Expected a condition expression or object.");
		}

		const condition = value as Record<string, unknown>;
		const keys = Object.keys(condition);

		for (const kind of ["all", "any"] as const) {
			if (!Object.hasOwn(condition, kind)) continue;

			const entries = condition[kind];

			if (
				keys.length !== 1 ||
				!Array.isArray(entries) ||
				!entries.length ||
				entries.length > MAX_CONDITION_NODES
			) {
				this._throwError(
					`${kind} requires a non-empty array of at most ${MAX_CONDITION_NODES} conditions.`
				);
			}

			if (entries.length > 1) this._expressionCache ??= new Map();

			return this._trackNode({
				kind,
				conditions: entries.map(entry => this.compile(entry, depth + 1))
			});
		}

		if (Object.hasOwn(condition, "not")) {
			if (keys.length !== 1) {
				this._throwError("not accepts only one condition.");
			}

			return this._trackNode({
				kind: "not",
				condition: this.compile(condition.not, depth + 1)
			});
		}

		if (
			keys.length !== 3 ||
			!["left", "operator", "right"].every(key => Object.hasOwn(condition, key))
		) {
			this._throwError("A comparison requires left, operator, and right.");
		}

		if (
			typeof condition.operator !== "string" ||
			!CONDITION_OPERATORS.has(condition.operator)
		) {
			this._throwError("Unknown condition operator.");
		}

		return this._compileComparison({
			left: this._compileOperand(condition.left),
			operator: condition.operator as ResponseConditionOperator,
			right: this._compileOperand(condition.right)
		});
	}

	/**
	 * Parses one expression against this compiler's resolved variable slots.
	 */
	private _compileExpression(value: string, depth: number): CompiledCondition {
		if (
			/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(value) &&
			value !== "true" &&
			value !== "false" &&
			value !== "null"
		) {
			return this._trackNode({
				kind: "value",
				operand: this._resolveVariable(value)
			});
		}

		this._source = value;
		this._offset = 0;

		const result = this._parseDisjunction(depth);
		this._skipWhitespace();

		if (this._offset !== value.length) {
			this._throwError("Unexpected text in condition.");
		}

		return result;
	}

	/**
	 * Parses disjunctions after conjunctions, giving && a higher precedence than ||.
	 */
	private _parseDisjunction(depth: number): CompiledCondition {
		const first = this._parseConjunction(depth);
		if (!this._consumeToken("||")) return first;

		const conditions = [first];
		do {
			conditions.push(this._parseConjunction(depth));
		} while (this._consumeToken("||"));

		return this._trackNode({ kind: "any", conditions });
	}

	/**
	 * Parses a sequence whose conditions must all pass.
	 */
	private _parseConjunction(depth: number): CompiledCondition {
		const first = this._parseCondition(depth);
		if (!this._consumeToken("&&")) return first;

		const conditions = [first];
		do {
			conditions.push(this._parseCondition(depth));
		} while (this._consumeToken("&&"));

		return this._trackNode({ kind: "all", conditions });
	}

	/**
	 * Parses negation, grouped conditions, comparisons, and text-check calls.
	 */
	private _parseCondition(depth: number): CompiledCondition {
		this._validateDepth(depth);

		if (this._consumeToken("!")) {
			return this._trackNode({ kind: "not", condition: this._parseCondition(depth + 1) });
		}
		if (this._consumeToken("(")) {
			const condition = this._parseDisjunction(depth + 1);
			if (!this._consumeToken(")")) {
				this._throwError("Expected a closing parenthesis.");
			}

			return condition;
		}

		this._skipWhitespace();
		const call = /^(contains|starts_with|ends_with)\s*\(/.exec(
			this._source.slice(this._offset)
		);
		if (call) {
			this._offset += call[0].length;

			const left = this._readOperand();
			if (!this._consumeToken(",")) {
				this._throwError("Text checks require two operands separated by a comma.");
			}

			const right = this._readOperand();
			if (!this._consumeToken(")")) {
				this._throwError("Expected a closing parenthesis after the text check.");
			}

			return this._compileComparison({
				left,
				operator: call[1] as ResponseConditionOperator,
				right
			});
		}

		const left = this._readOperand();

		for (const [token, operator] of [
			["==", "eq"],
			["!=", "ne"],
			["<=", "lte"],
			[">=", "gte"],
			["<", "lt"],
			[">", "gt"]
		] as const) {
			if (this._consumeToken(token)) {
				return this._compileComparison({ left, operator, right: this._readOperand() });
			}
		}

		return this._trackNode({ kind: "value", operand: left });
	}

	/**
	 * Reads a declared variable or a JSON-compatible primitive literal.
	 */
	private _readOperand(): Operand {
		this._skipWhitespace();

		const character = this._source[this._offset];
		if (character === '"' || character === "'") {
			return this._compileLiteral(this._parseString(character));
		}

		const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(
			this._source.slice(this._offset)
		);
		if (number) {
			this._offset += number[0].length;
			return this._compileLiteral(Number(number[0]));
		}

		const name = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/.exec(
			this._source.slice(this._offset)
		);
		if (!name) {
			this._throwError("Expected a variable, quoted string, number, boolean, or null.");
		}
		this._offset += name[0].length;

		switch (name[0]) {
			case "true":
				return this._compileLiteral(true);
			case "false":
				return this._compileLiteral(false);
			case "null":
				return this._compileLiteral(null);
			default:
				return this._resolveVariable(name[0]);
		}
	}

	/**
	 * Reads quoted strings, including escaped quotes, control escapes, and Unicode escapes.
	 */
	private _parseString(quote: string): string {
		this._offset++;

		let value = "";
		const escapes: Record<string, string> = {
			n: "\n",
			r: "\r",
			t: "\t",
			b: "\b",
			f: "\f",
			'"': '"',
			"'": "'",
			"\\": "\\",
			"/": "/"
		};

		while (this._offset < this._source.length) {
			let character = this._source[this._offset++]!;

			if (character === quote) return value;
			if (character.charCodeAt(0) < 32) {
				this._throwError("Control characters must be escaped in condition strings.");
			}
			if (character === "\\") {
				character = this._source[this._offset++] ?? "";
				if (character === "u") {
					const hex = this._source.slice(this._offset, this._offset + 4);
					if (!/^[\da-fA-F]{4}$/.test(hex)) {
						this._throwError("Invalid Unicode escape in condition string.");
					}
					value += String.fromCharCode(parseInt(hex, 16));
					this._offset += 4;
					continue;
				}

				if (!Object.hasOwn(escapes, character)) {
					this._throwError("Invalid escape in condition string.");
				}
				character = escapes[character]!;
			}

			value += character;
		}

		return this._throwError("Unclosed quoted string in condition.");
	}

	/**
	 * Validates structured operands; strings are literals and $var explicitly references metadata.
	 */
	private _compileOperand(value: unknown): Operand {
		if (value && typeof value === "object" && !Array.isArray(value)) {
			const reference = value as Record<string, unknown>;
			if (Object.keys(reference).length !== 1 || typeof reference.$var !== "string") {
				this._throwError("A variable reference must contain only $var.");
			}

			return this._resolveVariable(reference.$var);
		}

		return this._compileLiteral(value);
	}

	/**
	 * Resolves only declared primitive variables, including collection-item aliases.
	 */
	private _resolveVariable(name: string): Operand {
		if (!name || name.length > MAX_CONDITION_LENGTH) {
			this._throwError("Invalid condition variable name.");
		}

		const index = this._resolver.get(name);
		if (index === undefined) {
			this._throwError(`Unknown response variable "${name}".`);
		}

		const definition = this._resolver.getDefinition(index);
		if (definition.type === "collection") {
			this._throwError("Conditions cannot use collection variables directly.");
		}

		return { kind: "variable", value: index, type: definition.type };
	}

	/**
	 * Accepts finite primitive literals with bounded text size.
	 */
	private _compileLiteral(value: unknown): Operand {
		if (value === null) return { kind: "literal", value, type: "null" };
		if (
			typeof value !== "string" &&
			typeof value !== "number" &&
			typeof value !== "boolean"
		) {
			this._throwError("Condition operands must be primitive values or $var references.");
		}
		if (typeof value === "string" && value.length > MAX_CONDITION_LENGTH) {
			this._throwError("Condition string literal is too long.");
		}
		if (typeof value === "number" && !Number.isFinite(value)) {
			this._throwError("Condition numbers must be finite.");
		}

		return { kind: "literal", value, type: typeof value as "string" | "number" | "boolean" };
	}

	/**
	 * Rejects incompatible comparisons during compilation rather than coercing runtime values.
	 */
	private _compileComparison(data: {
		left: Operand;
		operator: ResponseConditionOperator;
		right: Operand;
	}): CompiledCondition {
		const { left, operator, right } = data;

		if (operator === "eq" || operator === "ne") {
			if (left.type !== right.type && left.type !== "null" && right.type !== "null") {
				this._throwError("Equality comparisons require matching operand types.");
			}
		} else {
			const expected = ["lt", "lte", "gt", "gte"].includes(operator) ? "number" : "string";
			if (left.type !== expected || right.type !== expected) {
				this._throwError(`${operator} requires two ${expected} operands.`);
			}
		}

		return this._trackNode({ kind: "compare", ...data });
	}

	/**
	 * Bounds the total compiled expression size across all structured and textual branches.
	 */
	private _trackNode(node: CompiledCondition): CompiledCondition {
		if (++this._nodes > MAX_CONDITION_NODES) {
			this._throwError(`Conditions cannot exceed ${MAX_CONDITION_NODES} operations.`);
		}

		return node;
	}

	/**
	 * Bounds recursive groups and structured logical conditions.
	 */
	private _validateDepth(depth: number): void {
		if (depth > MAX_CONDITION_DEPTH) {
			this._throwError(`Conditions cannot exceed ${MAX_CONDITION_DEPTH} nested levels.`);
		}
	}

	/**
	 * Advances over whitespace without changing the expression grammar.
	 */
	private _skipWhitespace(): void {
		while (
			/\s/.test(this._source[this._offset] ?? "") &&
			this._offset < this._source.length
		) {
			this._offset++;
		}
	}

	/**
	 * Consumes one exact grammar token after optional whitespace.
	 */
	private _consumeToken(token: string): boolean {
		this._skipWhitespace();
		if (!this._source.startsWith(token, this._offset)) return false;
		this._offset += token.length;
		return true;
	}

	/**
	 * Reports a compile-time condition error at the containing template path.
	 */
	private _throwError(message: string): never {
		throw new ResponseTemplateCompilationError(message, this._path);
	}
}
