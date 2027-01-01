import { createTsupConfig } from "../../tsup.config.js";

// The key helpers need node:crypto. The main entry is reached from the browser through
// @repaint/config, so they get an entry of their own. The catalog is large and only the dev panel
// reads it, so it gets one too.
export default createTsupConfig({
	entry: {
		index: "src/index.ts",
		keys: "src/TierKeys.ts",
		catalog: "src/Catalog.ts"
	}
});
