/**
 * Records what the TypeScript version answers, for recorded.rs to hold the Rust version to.
 *
 *   bun crates/text/tests/record.ts <folder with the TypeScript version, installed>
 */
import { join, resolve } from "node:path";

const reference = resolve(process.argv[2] ?? "../Repaint");
const { parseDuration } = await import(join(reference, "packages/utils/src/Duration.ts"));
const { PermanentExpirationRegex } = await import(join(reference, "packages/utils/src/Constants.ts"));
const { default: ms } = await import(Bun.resolveSync("ms", join(reference, "packages/utils")));

const numbers = ["0", "1", "007", "1.5", ".5", "5.", "1.2.3", "-1", "+1", "1e3", "", "0.0001", "99999999999999999999", "9".repeat(320), "1,5", "١"];
const units = ["", ..."ms msec msecs millisecond milliseconds s sec secs second seconds m min mins minute minutes h hr hrs hour hours d day days w week weeks mo month months y yr yrs year years M D x".split(" ")];
const spaces = ["", " ", "   ", "\t", "\u00a0"];
const durations = [
	...numbers.flatMap(number => units.flatMap(unit => spaces.map(space => number + space + unit))),
	...["soon", "1d2h", "Infinity", "NaN", "\ufeff1d\ufeff", "\u00851d", "\u20031d\n", "1 D", "1\u017f", `${"0".repeat(98)}1d`, `${"0".repeat(99)}1d`, "0x10", "😀"]
];
const lengths = [0, 0.5, 1, 499, 999, 999.9, 1_000, 1_499, 1_500, 59_499, 59_999, 60_000, 89_999, 90_000, 3_599_999, 3_600_000, 5_400_000, 86_399_999, 86_400_000, 129_600_000, 604_800_000, 31_557_600_000, 1e15, -1, -1_000, -1_500, -2_500, -90_000, -129_600_000];
const permanents = ["permanent", "PERM", "p", "Infinity", "inf", "forever", "never", "", " p", "p ", "perma", "neve\u0280", "in\ufb01nity"];

await Bun.write(
	join(import.meta.dir, "recorded.json"),
	`${JSON.stringify(
		{
			parsed: [...new Set(durations)].map(text => [text, parseDuration(text)]),
			formatted: lengths.map(length => [length, ms(length, { long: true })]),
			permanent: permanents.map(text => [text, PermanentExpirationRegex.test(text)])
		},
		null,
		"\t"
	)}\n`
);
