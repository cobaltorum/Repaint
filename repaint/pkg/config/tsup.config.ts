import { createTsupConfig } from "../../../tsup.config.js";

// The expression compiler, the tier limits, the dictionary helpers, and the detection rules have no
// native dependencies, so the dashboard can use them in the browser, and services can read tier
// limits, without loading the rest of the configuration and its native regex engine. The detection
// rules import only the dependency-free entries of other packages for the same reason.
export default createTsupConfig({
	entry: {
		index: "src/index.ts",
		expressions: "src/custom-commands/Expressions.ts",
		tiers: "src/Tiers.ts",
		dictionaries: "src/dictionaries/index.ts",
		detection: "src/detection/index.ts"
	}
});
