import { createTsupConfig } from "../../../tsup.config.js";

// Durations and constants have no native dependencies, so the detection rules can load them in the
// browser without the regex engine the main entry brings.
export default createTsupConfig({
	entry: {
		index: "src/index.ts",
		constants: "src/Constants.ts",
		duration: "src/Duration.ts"
	}
});
