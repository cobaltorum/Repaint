import { createTsupConfig } from "../../tsup.config.js";

// The key helpers need node:crypto. The main entry is reached from the browser through
// @repaint/config, so they get an entry of their own.
export default createTsupConfig({
	entry: {
		index: "src/index.ts",
		keys: "src/TierKeys.ts"
	}
});
