import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const platform = process.platform;
const architecture = process.arch;

const target =
	platform === "win32" && architecture === "x64"
		? "win32-x64-msvc"
		: platform === "linux" && architecture === "x64"
			? "linux-x64-gnu"
			: platform === "linux" && architecture === "arm64"
				? "linux-arm64-gnu"
				: platform === "darwin" && architecture === "x64"
					? "darwin-x64"
					: platform === "darwin" && architecture === "arm64"
						? "darwin-arm64"
						: null;

if (!target) {
	throw new Error(`@repaint/regex does not support ${platform}-${architecture}.`);
}

const binding = require(`./repaint_regex.${target}.node`);

export const LiteralMatcher = binding.LiteralMatcher;
export const PatternMatcher = binding.PatternMatcher;
export const validatePattern = binding.validatePattern;
export const validateAutomodPattern = binding.validateAutomodPattern;
export const disguiseReadings = binding.disguiseReadings;
export const readDisguisedEntry = binding.readDisguisedEntry;
