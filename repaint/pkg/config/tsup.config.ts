import { createTsupConfig } from "../../../tsup.config.js";

// The expression compiler, the command list, the tier limits, the dictionary helpers, the detection rules, and the log settings have no
// native dependencies, so the dashboard can use them in the browser, and services can read tier
// limits, without loading the rest of the configuration and its native regex engine. The detection
// rules import only the dependency-free entries of other packages for the same reason.
export default createTsupConfig({
	entry: {
		index: "src/index.ts",
		expressions: "src/custom-commands/Expressions.ts",
		commands: "src/Commands.ts",
		tiers: "src/Tiers.ts",
		dictionaries: "src/dictionaries/index.ts",
		detection: "src/detection/index.ts",
		logging: "src/Logging.ts"
	}
});
