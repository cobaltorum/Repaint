/**
 * Records what the TypeScript version answers, for recorded.rs to hold the Rust version to.
 *
 *   bun crates/config/tests/record.ts <folder with the TypeScript version, installed>
 *
 * More arguments record a larger random comparison elsewhere: <file> <cases> <seed>. Point
 * REPAINT_RECORDED at that file to check it.
 */
import { join, resolve } from "node:path";
import { commands, recordCommands } from "./commands";
import { detection, recordDetection } from "./detection";
import { examples } from "./examples";
import { recordExpressions } from "./expressions";
import { recordWhole } from "./whole";

const reference = resolve(process.argv[2] ?? "../Repaint");
const output = process.argv[3] ?? join(import.meta.dir, "recorded.json");
const count = Number(process.argv[4] ?? 600);
let seed = Number(process.argv[5] ?? 1);
const config = await import(join(reference, "packages/config/src/index.ts"));

const random = () => {
	seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
	return (seed >>> 8) / 0x1000000;
};
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;

const schemas: Record<string, any> = {
	guild: config.GuildConfigSchema,
	instance: config.GlobalConfigSchema,
	user: config.UserConfigSchema
};

Object.assign(examples.guild!, {
	commands,
	detection,
	// How punishment commands were saved before custom commands.
	old_commands: { punishments: [{ name: "spam", action: "Ban", reason: "Spam", duration: "7d" }, { name: "calm", action: "Mute", description: "Calm down." }] }
});

/** Everything seen in an example is material to damage another with. */
const values: any[] = [
	null, true, false, 0, 1, -1, 2.5, 1e16, -1e16, "", " ", "x", "0", "constructor", [], {}, [[]],
	"123456789012345678", "12345678901234567", "permanent", "5m", " 7d ", "29d", "0s", "1e3", "🦀",
	"🦀".repeat(23), "x".repeat(65), "x".repeat(1_025), "${message_channel_id}", "${target_id}",
	"https://example.com/a\nb", " https://example.com ", "http:example.com", "nonsense", "own.app"
];
const names: string[] = [];
const collect = (value: any) => {
	if (value === null || typeof value !== "object") return void values.push(value);
	if (JSON.stringify(value).length < 600) values.push(value);
	for (const [key, child] of Object.entries(value)) {
		if (!Array.isArray(value)) names.push(key);
		collect(child);
	}
};
collect(Object.values(examples));

function damage(value: any, chance: number): any {
	if (random() < chance) return structuredClone(pick(values));
	if (typeof value === "number" && random() < chance * 3)
		return pick([value - 1, value + 1, value * 10, -value, value + 0.5, value * 1_000]);
	if (typeof value === "string" && random() < chance * 3)
		return pick([` ${value}\ufeff`, value.toUpperCase(), value.slice(1), value.repeat(5), `${value}🦀`]);
	if (Array.isArray(value)) {
		const items = value.map(item => damage(item, chance));
		if (random() < chance) items.splice(Math.floor(random() * items.length), 1);
		if (random() < chance * 2 && items.length) items.push(structuredClone(pick(items)));
		if (random() < chance) items.push(structuredClone(pick(values)));
		if (random() < chance / 3 && items.length)
			return Array.from({ length: pick([11, 26, 51, 101]) }, () => items[0]);
		return items;
	}
	if (value && typeof value === "object") {
		const fields: any = {};
		for (const [key, child] of Object.entries(value)) {
			if (random() < chance) continue;
			fields[random() < chance / 3 ? pick(names) : key] = damage(child, chance);
		}
		if (random() < chance) fields[pick(names)] = structuredClone(pick(values));
		return fields;
	}
	return value;
}

function answer(schema: string, value: unknown) {
	const result = schemas[schema].safeParse(value);
	if (result.success) return { value: result.data };
	return { issues: result.error.issues.map((issue: any) => ({ path: issue.path, message: issue.message })) };
}

/** Keeps only the field a case is about, since the rest of its answer is the defaults. */
function record(schema: string, field: string, value: unknown) {
	field = field.replace("old_", "");
	const settings: Record<string, unknown> = { ...(schema === "instance" && { database: examples.instance!.database }), [field]: value };
	const found: any = answer(schema, settings);
	return { schema, field, settings, answer: found.value ? { value: found.value[field] } : found };
}

const cases = [];
for (const [schema, fields] of Object.entries(examples))
	for (const [field, value] of Object.entries(fields)) cases.push(record(schema, field, value));
const refused = cases.filter(found => found.answer.issues);
if (refused.length) console.log("Examples that don't pass:", JSON.stringify(refused.map(found => found.answer)));

const all = cases.slice();
while (cases.length < count) {
	const { schema, field, settings } = pick(all);
	const damaged = damage(settings[field], pick([0.005, 0.02, 0.06]));
	const json = JSON.stringify(damaged);
	if (json === undefined || json.length > 40_000 || json.includes("__proto__")) continue;
	if (output.endsWith("recorded.json") && json.length > 4_000) continue;
	let found;
	try {
		found = record(schema, field, JSON.parse(json));
	} catch {
		// TypeScript can't read an old punishment command without an action. Rust says what's wrong.
		continue;
	}
	// Rust checks every webhook's URL before its channel. TypeScript does the opposite for this one.
	const evidence = found.answer.issues?.filter((issue: any) => issue.path[1] === "media_evidence" && issue.path[2] === "webhook");
	if (evidence?.length > 1) continue;
	// Rust text can't hold half an emoji.
	if (!/\\ud[89a-f]/i.test(JSON.stringify(found))) cases.push(found);
}

const passed: Record<string, unknown[]> = {};
for (const { schema, field, settings, answer } of cases)
	if (schema === "guild" && answer.value) (passed[field] ??= []).push(settings[field]);

const problems = new Set(cases.flatMap(found => found.answer.issues ?? []).map(issue => issue.message.replace(/"[^"]*"/g, "")));
await Bun.write(output, JSON.stringify({
	defaults: { guild: schemas.guild.parse({}), user: schemas.user.parse({}) },
	cases,
	revisions: all.map(({ settings }) => [settings, config.createConfigHash(settings)]),
	limits: Object.fromEntries(
		Object.entries(config.TIER_LIMITS as Record<string, any>).map(([key, limit]) => [
			key,
			{ ...limit, ceiling: config.hasLimitCeiling(key) ? config.limitCeiling(key) : null, message: limit.values.map((value: number) => config.limitMessage(key, value)) }
		])
	),
	bytes: [0, 1_023, 1_024, 1_600, 52_428_800, 1_073_741_824, 1_610_612_736, 1_127_428_915].map(size => [size, config.formatBytes(size)]),
	commands: recordCommands(config, random, pick, output.endsWith("recorded.json") ? 100 : count),
	detection: recordDetection(config, random, pick, output.endsWith("recorded.json") ? 100 : count),
	whole: recordWhole(config, random, pick, output.endsWith("recorded.json") ? 40 : Math.ceil(count / 10), passed),
	expressions: recordExpressions(config, random, pick, count),
	thresholdVariables: config.ThresholdMessageVariableDefinitions
}));
console.log(`${cases.length} cases, ${cases.filter(found => found.answer.issues).length} refused, ${problems.size} kinds of problem`);
