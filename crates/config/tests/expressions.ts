/** Records what the TypeScript version makes of random expressions. */

const text = (example: string, nullable = false) => ({ type: "string", description: "", example, nullable });
const number = (example: number, nullable = false) => ({ type: "number", description: "", example, nullable });

const scope: Record<string, any> = {
	name: text("Ada Lovelace"),
	"args.reason": text("  Spam,\tspam, and  SPAM ", true),
	"args.emoji": text("a🦀b İß ΑΣ 5٣"),
	empty: text("", true),
	missing: text("", true),
	count: number(7),
	half: number(-2.5),
	zero: number(0),
	maybe: number(4, true),
	is_new: { type: "boolean", description: "", example: true },
	"vars.words": { type: "collection", description: "", items: { value: text("one") }, example: [{ value: "one" }, { value: "two" }] },
	"steps.history.infractions": {
		type: "collection",
		description: "",
		items: { id: number(1), reason: text("Spam") },
		example: [{ id: 1, reason: "Spam" }]
	}
};
const values: Record<string, unknown> = Object.fromEntries(Object.entries(scope).map(([name, definition]) => [name, definition.example]));
values.empty = null;
values["vars.words"] = ["one", "two", "3", "one"];
delete values.missing;

const literals = [
	"0", "1", "2", "3", "-1", "2.5", "-0", "100", "0.1", "1e3", "007", "true", "false", "null", '""', "' '", '"a"', '"b İ"', "'spam'", '","',
	'"🦀"', String.raw`"\n\t\\\"\'"`, String.raw`"\x"`, '"0x1F"', '" 12.50 "', '"Infinity"', '"open', "12345678901234567890", "9".repeat(310)
];
const operators = ["||", "&&", "==", "!=", "<", "<=", ">", ">=", "+", "-", "*", "/", "%"];

export function recordExpressions(config: any, random: () => number, pick: <T>(items: readonly T[]) => T, count: number) {
	const names: string[] = config.ExpressionFunctionNames;
	const variables = Object.keys(scope);

	// Most calls get values of the kinds their function needs, so that they run.
	const kinds: Record<string, string[]> = {
		text: ["name", "args.reason", "args.emoji", "empty", "missing", '"a"', '" "', '"🦀"', "'ada l'", '""', '"spam"'],
		number: ["count", "half", "zero", "1", "2", "3", "-1", "2.5", "50", "coalesce(maybe, 0)", "length(name)"],
		list: ["vars.words", 'list("a", 2, null)', "list()", 'split(name, "a")', 'split(args.emoji, "")', 'split(args.reason, ",")', 'append(vars.words, name)'],
		any: [...variables, ...literals.slice(0, 5)]
	};
	const signatures: Record<string, string[]> = {
		lower: ["text"], upper: ["text"], trim: ["text"], length: ["any"], round: ["number"], floor: ["number"], ceil: ["number"], abs: ["number"],
		min: ["number", "number", "number"], max: ["number", "number"], coalesce: ["text", "text"], if: ["any", "text", "text"], contains: ["text", "text"],
		list: ["text", "number", "text"], split: ["text", "text"], join: ["list", "text"], item: ["list", "number"], pick: ["list"], shuffle: ["list"],
		append: ["list", "text"], remove: ["list", "text"], starts_with: ["text", "text"], ends_with: ["text", "text"], exists: ["any"], number: ["text"],
		text: ["any"], now: [], random: ["number", "number"], char_at: ["text", "number"], substring: ["text", "number", "number"], index_of: ["text", "text"],
		replace: ["text", "text", "text"], repeat: ["text", "number"], word: ["text", "number"], word_count: ["text"], set_char: ["text", "number", "text"],
		reveal: ["text", "text", "text"]
	};
	const typed = (kind: string): string => {
		if (random() < 0.7) return pick(kinds[kind]!);
		const makers: Record<string, string[]> = {
			text: ["lower", "upper", "trim", "join", "item", "pick", "text", "char_at", "substring", "replace", "repeat", "word", "set_char", "reveal"],
			number: ["round", "floor", "ceil", "abs", "min", "max", "random", "index_of", "word_count", "length", "now"],
			list: ["split", "shuffle", "append", "remove", "list"],
			any: names
		};
		return call(pick(makers[kind]!));
	};
	const call = (name: string): string => {
		const values = (signatures[name] ?? []).map(typed);
		if (random() < 0.05) values.pop();
		if (random() < 0.05) values.push(pick(literals));
		return `${name}(${values.join(pick([",", ", ", " , "]))})`;
	};

	const make = (depth: number): string => {
		const roll = random();
		if (depth === 0 || roll < 0.2) return random() < 0.6 ? pick(variables) : pick(literals);
		if (roll < 0.55) return call(pick(names));
		if (roll < 0.9) return `${make(depth - 1)}${pick(["", " ", "\n"])}${pick(operators)}${pick(["", " "])}${make(depth - 1)}`;
		if (roll < 0.95) return `${pick(["!", "-", "!!"])}${make(depth - 1)}`;
		return `(${make(depth - 1)})`;
	};
	const breakIt = (source: string): string => {
		const at = Math.floor(random() * (source.length + 1));
		return source.slice(0, at) + pick(["", "(", ")", ",", " ", ".", "🦀", "!", "=", '"', "x", "\ufeff", "\x85", "-", "5"]) + source.slice(at + pick([0, 1, 2]));
	};

	const sources = [
		"", "  ", "x".repeat(1_025), "nothing", "constructor(1)", "toString", "a.b()", `${"(".repeat(25)}1${")".repeat(25)}`, `${"(".repeat(24)}1${")".repeat(24)}`,
		`${"!".repeat(25)}1`, Array(65).fill("1").join("+"), Array(64).fill("1").join("+"), "1 / zero", "1 % zero", "zero / count", "if(true, 1, 1 / zero)",
		"steps.history.infractions", "text(steps.history.infractions)", "random(1.2, 1.8)", 'repeat("🦀🦀", 100)', 'word("", 1)', "number(is_new)", "is_new + 1", "true + null",
		...variables, ...literals, ...names, ...names.map(name => `${name}()`)
	];
	while (sources.length < count * 2) {
		const source = make(pick([1, 2, 3]));
		sources.push(random() < 0.15 ? breakIt(source) : source);
	}

	const kept = { random: Math.random, now: Date.now, split: String.prototype.split };
	// Replacing empty text puts the replacement inside emoji in TypeScript. Rust keeps them whole.
	let isTorn = false;
	String.prototype.split = function (this: string, ...rest: any[]) {
		if (rest[0] === "" && /[\ud800-\udfff]/.test(this)) isTorn = true;
		return (kept.split as any).apply(this, rest);
	} as any;
	const cases: [string, unknown][] = [];
	for (const source of sources) {
		let seed = 1;
		Math.random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
		Date.now = () => 1_767_225_600_000;
		isTorn = false;
		const answer = run(config, source);
		// Rust text can't hold half an emoji.
		if (!isTorn && !/\\ud[89a-f]/i.test(JSON.stringify([source, answer]))) cases.push([source, answer]);
	}
	Math.random = kept.random;
	Date.now = kept.now;
	String.prototype.split = kept.split;

	return { names, scope, values, cases };
}

function run(config: any, source: string) {
	let expression;
	try {
		expression = config.compileExpression(source, config.createExpressionScope(scope));
	} catch (error: any) {
		return { message: error.message, offset: error.offset };
	}
	let value;
	try {
		// Rust gives nothing instead of an infinite number, as JSON does.
		const result = JSON.parse(JSON.stringify(config.evaluateExpression(expression, values)));
		value = [result, config.isTruthy(result)];
	} catch (error: any) {
		value = error.message;
	}
	return { type: expression.type, variables: expression.variables, value };
}
