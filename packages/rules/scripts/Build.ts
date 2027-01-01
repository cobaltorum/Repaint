import { $ } from "bun";
import { mkdir } from "node:fs/promises";

/** Builds the two WebAssembly files from crates/rules-wasm. */
const root = `${import.meta.dir}/../../..`;
const built = `${root}/target/wasm32-unknown-unknown/wasm/repaint_rules.wasm`;
const target = `${import.meta.dir}/../wasm`;

await mkdir(target, { recursive: true });

for (const [name, features] of [
	["browser", []],
	["server", ["--features", "server"]]
] as const) {
	await $`cargo build -p repaint-rules --lib --target wasm32-unknown-unknown --profile wasm ${features}`.cwd(
		root
	);
	await Bun.write(`${target}/${name}.wasm`, Bun.file(built));
}
