import { createTsupConfig } from "../../../tsup.config.js";

// The built-in actions have no dependencies, so the dashboard's message editor can list them in the
// browser without loading every response definition.
export default createTsupConfig({
	dts: false,
	entry: {
		index: "src/index.ts",
		actions: "src/responses/Actions.ts"
	}
});
