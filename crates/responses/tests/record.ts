/**
 * Records what the TypeScript version answers, for recorded.rs to hold the Rust version to.
 *
 *   bun crates/responses/tests/record.ts <folder with the TypeScript version, installed>
 */
import { join, resolve } from "node:path";

const reference = resolve(process.argv[2] ?? "../Repaint");
const responses = await import(join(reference, "packages/responses/src/index.ts"));

type Template = Record<string, unknown>;
export interface Case {
	template: Template;
	/** The message whose variables it uses, instead of the ones below. */
	key?: string;
	/** Values that replace the examples. */
	values?: Record<string, unknown>;
	/** Variables left out. */
	without?: string[];
	format?: "text";
}

const string = (example: string) => ({ type: "string", description: "Text.", example });
export const definitions = {
	name: string("Ada Lovelace"),
	long: string("word ".repeat(2_000)),
	id: string("123456789012345678"),
	record: string("42"),
	url: string("https://example.com/a.png"),
	blank: string(" \ufeff\n"),
	emoji: string("ǆ😀 straße ΟΔΟΣ"),
	"args.user.tag": string("ada"),
	missing: { ...string("Maybe"), nullable: true },
	count: { type: "number", description: "A number.", example: 1_234.5 },
	big: { type: "number", description: "A number.", example: 1e21 },
	zero: { type: "number", description: "A number.", example: 0 },
	yes: { type: "boolean", description: "A choice.", example: true },
	no: { type: "boolean", description: "A choice.", example: false },
	roles: {
		type: "collection",
		description: "Roles.",
		items: {
			name: string("Mods"),
			size: { type: "number", description: "A number.", example: 2, nullable: true },
			members: { type: "collection", description: "Members.", items: { id: string("1") }, example: [] }
		},
		example: [
			{ name: "Mods", size: 2, members: [{ id: "1" }, { id: "2" }] },
			{ name: "Admins", size: null, members: [] },
			{ name: "Owners", size: 0, members: [{ id: "3" }] }
		]
	}
};

const text = (content: unknown): Template => ({ content });
const v2 = (...components: unknown[]): Template => ({ flags: 32_768, components });
const row = (...components: unknown[]) => ({ type: 1, components });
const button = (fields: object) => ({ type: 2, style: 1, label: "Go", ...fields });
const embed = (...embeds: unknown[]): Template => ({ embeds });
const when = (condition: unknown) => text({ $if: condition, $then: "yes", $else: "no" });
const option = (fields: object) => ({ label: "One", value: "1", ...fields });
const select = (fields: object) => v2(row({ type: 3, custom_id: "a", options: [option({})], ...fields }));
const nested = (depth: number, make: (inner: unknown) => unknown, inner: unknown) => {
	let value = inner;
	for (let index = 0; index < depth; index += 1) value = make(value);
	return value;
};
const loop = (fields: object) => text({ $each: "roles", $as: "role", $template: "${role.name}", ...fields });

const strings = [
	"", " ", "plain", "$ { {{ }} } $}", "${name}", "${ name }", "${name", "${}", "${nope}", "${na-me}", "${roles}", "${toString}",
	"${count} ${big} ${zero} ${yes} ${no} ${missing}", "${args.user.tag}", "${args.user}", "${name|lower}", "${name|upper|lower}",
	"${emoji|upper}", "${emoji|lower}", "${emoji|capitalize}", "${name|capitalize|upper}", "${name|nope}", "${name|}", "${name|lower:1}",
	"${name|truncate}", "${name|truncate:}", "${name|truncate:0}", "${name|truncate:6001}", "${name|truncate:99999999999999999999999}",
	"${name|truncate:-1}", "${name|truncate:5|truncate:6}", "${name|truncate: 5 }", "${name|truncate:1}", "${name|truncate:2}", "${long|truncate:80}", "${long|truncate:6000}",
	"${long|truncate:25}", "${long|truncate:28}", "${emoji|truncate:3|upper}", "${name|\u00a0lower}",
	"{{#if name}}a{{/if}}", "{{#if no}}a{{else}}b{{/if}}", "{{#if yes}}{{#if no}}a{{else}}b{{/if}}c{{else}}d{{/if}}e",
	"{{#if}}a{{/if}}", "{{#ifname}}a{{/if}}", "{{#if name}}a", "{{#if name}}a{{else}}b", "{{#if name}}a{{else}}b{{else}}c{{/if}}",
	"{{else}}", "{{/if}}", "{{else }}", "{{/if }}", "{{#if name", "{{#if name == \"}}\"}}a{{else}}b{{/if}}", "{{#if name == \"\\\"}}\"}}a{{else}}b{{/if}}",
	"{{#if name}}${nope}{{/if}}", "{{#if blank}}a{{else}}b{{/if}}", `{{#if ${" ".repeat(2_040)}name}}a{{/if}}`, `{{#if ${" ".repeat(2_050)}name}}a{{/if}}`,
	nested(32, inner => `{{#if yes}}${inner}{{/if}}`, "a"), nested(33, inner => `{{#if yes}}${inner}{{/if}}`, "a"), "a".repeat(2_001), "${long}", "{{name}}", "{{{#if yes}}a{{/if}}}", "$${name}"
];

const conditions: unknown[] = [
	"name", "!name", "missing", "zero", "count", "yes && no", "yes || no", "no && no || yes", "yes || no && no", "!(yes && no)", "!!yes", "(yes", "yes)", "yes no", "yes &&", "& yes",
	"count == 1234.5", "count == 1.2345e3", "count > 1", "count >= 1234.5", "count < 1", "count <= -1", "zero == -0", "count == 01", "count == 1e999", "count == .5", "count == 1.", "count == \"1\"", "count != null",
	"missing == null", "null == null", "null", "true", "false", "true == yes", "0", "\"\"", "\" \"", "'a'", "name == 'Ada Lovelace'", "name == \"ada\"", "name > \"a\"", "yes < no",
	"contains(name, \"Love\")", "contains (name,'x')", "starts_with(name, 'Ada')", "ends_with(name, 'lace')", "contains(name)", "contains(name, 'a'", "contains(count, 'a')", "contains", "contains(name, name) == true",
	"name == \"\\u0041da Lovelace\"", "name == \"\\u00\"", "name == \"\\x\"", "name == \"\\", "name == \"a\nb\"", "name == \"\\n\\r\\t\\b\\f\\'\\/\\\\\"", "name == \"open", "\"\\ud83d\\ude00\" == \"😀\"",
	"nope", "roles", "roles == null", "args.user.tag", "args.", "_a", "a.1", "count\u00a0>\ufeff1", " ", "", "x".repeat(2_049), `name == "${"x".repeat(2_030)}"`, nested(16, inner => `(${inner})`, "yes"), nested(17, inner => `(${inner})`, "yes"), nested(16, inner => `!${inner}`, "yes"), nested(17, inner => `!${inner}`, "yes"),
	Array(127).fill("yes").join("||"), Array(128).fill("yes").join("||"), undefined, null, 1, true, [], {}, ["name"],
	{ all: ["yes", "no"] }, { any: ["yes", "no"] }, { not: "yes" }, { all: [] }, { any: "yes" }, { all: ["yes"], any: ["yes"] }, { not: "yes", all: ["no"] }, { not: "yes", other: 1 }, { all: Array(129).fill("yes") }, { all: Array(127).fill("yes") }, { all: Array(128).fill("yes") },
	{ left: { $var: "name" }, operator: "eq", right: "Ada Lovelace" }, { left: "name", operator: "eq", right: "name" }, { left: { $var: "count" }, operator: "gt", right: 5 }, { left: { $var: "count" }, operator: "contains", right: 5 },
	{ left: 1, operator: "nope", right: 1 }, { left: 1, operator: 1, right: 1 }, { left: 1, operator: "eq" }, { left: 1, operator: "eq", right: 1, extra: 1 }, { left: [], operator: "eq", right: 1 }, { left: { $var: 1 }, operator: "eq", right: 1 }, { left: { $var: "name", a: 1 }, operator: "eq", right: 1 }, { left: { $var: "" }, operator: "eq", right: 1 }, { left: { $var: "roles" }, operator: "eq", right: 1 }, { left: "x".repeat(2_049), operator: "eq", right: "a" }, { left: null, operator: "ne", right: { $var: "missing" } }, { left: null, operator: "lt", right: 1 },
	nested(16, inner => ({ not: inner }), "yes"), nested(17, inner => ({ not: inner }), "yes")
];

const templates: Template[] = [
	{}, { nope: 1 }, { content: "a", tts: true }, { content: null }, { content: 5 }, { content: ["a"] }, { content: "a", allowed_mentions: null }, { content: "a", allowed_mentions: [] }, { content: "a", allowed_mentions: { parse: ["users"] } },
	{ content: "a", flags: "4" }, { content: "a", flags: 4 }, { content: "a", embeds: {} }, { content: "a", embeds: [] }, { content: "a", components: {} }, { content: "a", components: [] }, { content: "${name}", flags: null },
	...strings.map(text), ...conditions.map(when),
	text({ $then: "a" }), text({ $if: "yes" }), text({ $if: "no", $then: "a" }), text({ $if: "yes", $then: "a", $else: 1 }), text({ $if: "yes", $then: "a", $else: null }), text({ $if: "yes", $then: "a", nope: 1 }), text({ $if: "yes", $then: { $if: "no", $then: "a", $else: "b" }, $else: "c" }),
	text({ $if: "yes", $then: { $if: "no", $then: "a", $else: 2 }, $else: "c" }), text(nested(61, inner => ({ $if: "yes", $then: inner }), "a")), text(nested(63, inner => ({ $if: "yes", $then: inner }), "a")), text(nested(64, inner => ({ $if: "yes", $then: inner }), "a")),
	loop({}), loop({ $separator: ", " }), loop({ $separator: 1 }), loop({ $each: "name" }), loop({ $each: "nope" }), loop({ $each: "a b" }), loop({ $each: 1 }), loop({ $as: "1a" }), loop({ $as: "a.b" }), loop({ $as: undefined }), loop({ extra: 1 }), loop({ $template: undefined }), loop({ $template: 1 }), loop({ $template: null }), loop({ $template: ["a"] }), loop({ $template: { title: "a" } }), loop({ $template: { title: "a" }, $separator: "," }),
	loop({ $template: "${role.nope}" }), loop({ $template: "${role.}" }), loop({ $template: "${role}" }), loop({ $template: "${role.name.a}" }), loop({ $template: "${role.members}" }), loop({ $template: "${name}/${role.size}" }), loop({ $template: { $if: "role.size > 0", $then: "${role.name}" }, $separator: "|" }), loop({ $template: { $if: "role.size == null", $then: "a", $else: "b" } }),
	loop({ $template: { $each: "role.members", $as: "role", $template: "${role.id}", $separator: " " }, $separator: ";" }), loop({ $template: { $each: "role.members", $as: "member", $template: "${name}/${role.name}/${member.id}" } }), loop({ $template: { $each: "roles", $as: "other", $template: "a" } }), loop({ $template: { $each: "role.name", $as: "other", $template: "a" } }), loop({ $as: "args", $template: "${args.user.tag}" }),
	embed(), embed(null), embed("a"), embed({}), embed({ title: " " }), embed({ title: "a", url: "", timestamp: " ", image: { url: "" }, thumbnail: {}, author: { name: "", url: "x" }, footer: { text: "" }, fields: [] }), embed({ title: "a", video: { url: "" } }), embed({ title: 1 }), embed({ title: "a", nope: "${name}", also: 1 }), embed({ description: "a", url: 1 }), embed({ description: "a", color: "1" }), embed({ description: "a", color: -1 }), embed({ description: "a", color: 1.5 }), embed({ description: "a", color: 16_777_216 }), embed({ description: "a", color: 16_777_215 }), embed({ description: "a", color: null }),
	embed({ author: null }), embed({ author: "a" }), embed({ author: { name: "a", url: 1 } }), embed({ author: { name: "a", icon_url: "", url: " " } }), embed({ footer: 1 }), embed({ footer: { text: "a", icon_url: 1 } }), embed({ footer: { text: "a", icon_url: "" } }), embed({ image: { url: "a" } }), embed({ image: "a" }), embed({ thumbnail: null }),
	embed({ fields: "a" }), embed({ fields: [1, { name: "a" }, { name: "a", value: "b" }] }), embed({ fields: [{ name: "a", value: "b", inline: "yes" }] }), embed({ fields: Array(26).fill({ name: "a", value: "b" }) }), embed({ fields: Array(25).fill({ name: "a", value: "b" }) }), embed({ fields: [{ name: "${long}", value: "${long}" }] }), embed({ title: "a".repeat(257) }), embed({ title: "${long}", description: "${long}", author: { name: "${long}" }, footer: { text: "${long}" } }), embed({ description: "${long}" }, { description: "${long}" }), embed(...Array(10).fill({ title: "a" })), embed(...Array(11).fill({ title: "a" })), embed(...Array(11).fill({ title: 1 })), embed({ $each: "roles", $as: "role", $template: { title: "${role.name}" } }), embed({ $if: "yes", $then: { $each: "roles", $as: "role", $template: { title: "a" } } }),
	{ content: "a", components: [row(button({ custom_id: "a" }))] }, { content: "a", components: Array(6).fill(row(button({ custom_id: "a" }))) }, { content: "a", components: [{ type: 10, content: "a" }] }, { ...v2({ type: 10, content: "a" }), content: "a" }, { ...v2({ type: 10, content: "a" }), embeds: [{ title: "a" }] }, { flags: 32_772.9, components: [{ type: 10, content: "a" }] },
	v2(), v2(1), v2({ type: "10" }), v2({ type: 99 }), v2({ type: 10 }), v2({ type: 10, content: " " }), v2({ type: 10, content: "${long}" }), v2({ type: 10, content: "a", id: 1 }, { type: 10, content: "a", id: 1 }), v2({ type: 10, content: "a", id: 0 }, { type: 10, content: "a", id: 0 }), v2({ type: 10, content: "a", id: -1 }), v2({ type: 10, content: "a", id: "1" }), v2({ type: 10, content: "a", spoiler: 1 }), v2(...Array(40).fill({ type: 14 })), v2(...Array(41).fill({ type: 14 })), v2({ type: 14, spacing: 3 }), v2({ type: 14, spacing: 2, divider: "a" }), v2({ type: 14, spacing: null }), v2({ type: 14, spacing: 1.5 }),
	v2({ type: 17, components: [] }), v2({ type: 17, components: [{ type: 17, components: [{ type: 14 }] }] }), v2({ type: 17, accent_color: null, components: [{ type: 14 }] }), v2({ type: 17, accent_color: -1, components: [{ type: 14 }] }), v2({ type: 17 }), v2({ type: 9, components: [{ type: 10, content: "a" }] }), v2({ type: 9, components: [{ type: 10, content: "a" }], accessory: { type: 11, media: { url: "${url}" } } }), v2({ type: 9, components: [{ type: 10, content: "a" }], accessory: { type: 11, media: { url: "ftp://a" } } }), v2({ type: 9, components: [{ type: 10, content: "a" }], accessory: { type: 11, media: { url: "https://a b" } } }), v2({ type: 9, components: [{ type: 10, content: "a" }], accessory: { type: 11, media: { url: "attachment://a" }, description: null } }), v2({ type: 9, components: Array(4).fill({ type: 10, content: "a" }), accessory: button({ custom_id: "a" }) }), v2({ type: 9, components: [{ type: 10, content: "a" }], accessory: button({ $action: "user.info" }) }),
	v2({ type: 12, items: [] }), v2({ type: 12, items: [{ media: { url: "https://a" } }] }), v2({ type: 12, items: [{ media: { url: "https://a" }, spoiler: 1 }] }), v2({ type: 12, items: [{ media: { url: "https://a" }, description: "${long}" }] }), v2({ type: 12, items: Array(11).fill({ media: { url: "https://a" } }) }), v2({ type: 13, file: { url: "https://a" } }), v2({ type: 13, file: { url: "attachment://a.txt" } }), v2({ type: 13, file: { url: "attachment://a/b" } }), v2({ type: 13 }),
	v2(row()), v2(row(button({ custom_id: "a" }), button({ custom_id: "a" }))), v2(row(button({}))), v2(row(button({ custom_id: "x".repeat(101) }))), v2(row(button({ custom_id: "a", style: 7 }))), v2(row(button({ custom_id: "a", style: "1" }))), v2(row(button({ custom_id: "a", label: "${long}" }))), v2(row(button({ custom_id: "a", label: null }))), v2(row(button({ custom_id: "a", label: "" }))), v2(row(button({ custom_id: "a", label: "", emoji: { name: "😀" } }))), v2(row(button({ custom_id: "a", emoji: { id: "1" } }))), v2(row(button({ custom_id: "a", emoji: { id: "${id}" } }))), v2(row(button({ custom_id: "a", emoji: null }))), v2(row(button({ custom_id: "a", emoji: "😀" }))),
	v2(row(button({ style: 5, url: "https://a" }))), v2(row(button({ style: 5, url: "attachment://a" }))), v2(row(button({ style: 5, url: "https://a", custom_id: "a" }))), v2(row(button({ style: 5, url: `https://${"a".repeat(505)}` }))), v2(row(button({ custom_id: "a", url: "https://a" }))), v2(row(button({ style: 6, sku_id: "${id}" }))), v2(row({ type: 2, style: 6, sku_id: "${id}" })), v2(row({ type: 2, style: 6, sku_id: "1" })), v2(row(...[1, 2, 3, 4, 5, 6].map(id => button({ custom_id: `${id}` })))),
	select({}), select({ options: [] }), select({ options: [option({}), option({})] }), select({ options: [option({ label: "" })] }), select({ options: [option({ description: 1 })] }), select({ options: [1] }), select({ max_values: 2 }), select({ min_values: 2 }), select({ min_values: null, max_values: null }), select({ max_values: 0 }), select({ placeholder: "${long}" }), select({ options: [option({ label: "${long}", description: "${long}" })] }), select({ options: [option({ default: true }), option({ value: "2", default: true })] }), select({ channel_types: [0] }), select({ options: Array.from({ length: 26 }, (_, index) => option({ value: `${index}` })) }),
	v2(row({ type: 5, custom_id: "a", default_values: [{ id: "${id}", type: "user" }] })), v2(row({ type: 5, custom_id: "a", default_values: [{ id: "${id}", type: "role" }] })), v2(row({ type: 7, custom_id: "a", max_values: 3, default_values: [{ id: "${id}", type: "user" }, { id: "${id}", type: "role" }] })), v2(row({ type: 7, custom_id: "a", max_values: 3, default_values: [{ id: "${id}", type: "user" }, { id: "${id}", type: "user" }] })), v2(row({ type: 6, custom_id: "a", default_values: [1, 2] })), v2(row({ type: 6, custom_id: "a", default_values: [] })), v2(row({ type: 6, custom_id: "a", default_values: null })), v2(row({ type: 8, custom_id: "a", channel_types: [0, 15] })), v2(row({ type: 8, custom_id: "a", channel_types: [1] })), v2(row({ type: 5, custom_id: "a" }, { type: 5, custom_id: "b" })), v2(row({ type: 5, custom_id: "a" }, button({ custom_id: "b" }))), v2(row({ type: 4, custom_id: "a" })),
	...["report.resolve", "user.info", "message.dismiss", "nope", "${name}", 5].flatMap(action => [undefined, "", " ", "${id}", "${record}", " 7 ", "0", "+7", "2147483648", "${long}", "${missing}", 5].map($target => v2(row(button({ $action: action, $target }))))),
	v2(row(button({ $action: "user.info" }), button({ $action: "user.info" }))), v2(row(button({ $action: "user.info", style: 5, url: "https://a" }))), v2(row(button({ $action: "report.warn", $target: "x", style: 6 }))), select({ options: [option({ $action: "user.info" })] }), select({ options: [option({ $action: "user.info" }), option({})] }), select({ options: [option({ $action: "report.mute", $target: "${name}" })] }), select({ options: [option({ $action: "report.mute", $target: "${record}" }), option({ $action: "report.kick", $target: "${record}" })] })
];

export const cases: Case[] = [
	...templates.map(template => ({ template })),
	...strings.slice(0, 12).map(content => ({ template: text([content, "b"]), format: "text" as const })),
	{ template: text([{ $if: "no", $then: "a" }]), format: "text" },
	{ template: text({ $each: "roles", $as: "role", $template: { title: "a" } }), format: "text" },
	{ template: { flags: 1 }, format: "text" },
	...[{ name: null }, { name: 1 }, { roles: {} }, { roles: [1] }, { roles: [{}] }, { roles: [{ name: "a", size: null, members: [{ id: null }] }] }, { roles: [{ name: "a", size: "1", members: [] }] }, { roles: [{ name: "a", size: 1, members: 1 }] }].map(values => ({ template: loop({ $template: "${name}" }), values })),
	{ template: text("${name}"), without: ["name"] },
	...["<@123456789012345678>", "a 😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀", "<:name:123456789012345678> and more words", "a  b   c", " ".repeat(90), "x".repeat(90)].flatMap(name =>
		[1, 2, 5, 10, 24, 27, 28, 29, 30, 31, 40, 50].map(limit => ({ template: text(`\${name|truncate:${limit}}`), values: { name: name.repeat(3) } }))
	)
];

/** What the TypeScript version makes of one case. */
export function answer({ template, key, values, without, format }: Case): unknown {
	const variables = key ? responses.RESPONSE_DEFINITIONS[key].variables : definitions;
	const given = { ...responses.createResponseVariableExample(variables), ...values };
	for (const name of without ?? []) delete given[name];

	let compiled;
	try {
		// Saved templates come out of the database as JSON, which has no undefined.
		compiled = responses.compileResponse("normal", variables, JSON.parse(JSON.stringify(template)), true, format);
	} catch (error) {
		const { message, path } = error as { message: string; path: unknown };
		return { error: { message, path } };
	}
	try {
		const render = format === "text" ? responses.renderCompiledText : responses.renderCompiledResponse;
		const { type, diagnostic, ...result } = render(compiled, "1", "test", given);
		if (diagnostic) result.issue = { code: diagnostic.code, message: diagnostic.message, path: diagnostic.path };
		return result;
	} catch (error) {
		return { throws: (error as Error).message.replace('Response "test" ', "") };
	}
}

if (import.meta.main) {
	const recorded = {
		definitions,
		actions: responses.RESPONSE_ACTIONS,
		cases: cases.map(input => ({ ...input, answer: answer(input) })),
		mentions: ["@everyone @here <@&123> <@456> @", "@&x @@here", "a"].map(input => [input, responses.breakMassMentions(input)]),
		budgets: [[100, 50], [30, 100], [2, 5], [1_000, 1_000]].map(([budget, most]) => {
			const texts = ["short", "a longer piece of text ".repeat(4), "x".repeat(200)];
			return [budget, most, texts, Object.values(responses.shareTextBudget({ a: texts[0], b: texts[1], c: texts[2] }, budget, most))];
		}),
		decoded: ["ta:user.info::0", "ta:report.warn:5:1", "report.warn:5", "user.info", "nope:1", "", "tas:0"].map(input => [input, responses.decodeAction(input)])
	};
	await Bun.write(join(import.meta.dir, "recorded.json"), `${JSON.stringify(recorded, null, "\t")}\n`);
}
