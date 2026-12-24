import { copyFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PackageDirectory = fileURLToPath(new URL("../", import.meta.url));

const result = spawnSync("cargo", ["build", "--release", "--locked"], {
	cwd: PackageDirectory,
	stdio: "inherit"
});

if (result.status !== 0) process.exit(result.status ?? 1);

const artifact =
	process.platform === "win32"
		? "target/release/repaint_automod.dll"
		: process.platform === "darwin"
			? "target/release/librepaint_automod.dylib"
			: "target/release/librepaint_automod.so";
const target =
	process.platform === "win32" && process.arch === "x64"
		? "win32-x64-msvc"
		: process.platform === "linux" && process.arch === "x64"
			? "linux-x64-gnu"
			: process.platform === "linux" && process.arch === "arm64"
				? "linux-arm64-gnu"
				: process.platform === "darwin" && process.arch === "x64"
					? "darwin-x64"
					: process.platform === "darwin" && process.arch === "arm64"
						? "darwin-arm64"
						: null;

if (!target) {
	throw new Error(`@repaint/automod-rs does not support ${process.platform}-${process.arch}.`);
}

copyFileSync(
	resolve(PackageDirectory, artifact),
	resolve(PackageDirectory, `repaint_automod.${target}.node`)
);
