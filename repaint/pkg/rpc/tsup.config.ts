import { createTsupConfig } from "../../../tsup.config.js";

export default createTsupConfig({
	entry: [
		"src/index.ts",
		"src/contract/index.ts",
		"src/redis/index.ts",
		"src/memory/index.ts"
	]
});
