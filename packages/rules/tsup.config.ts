import { createTsupConfig } from "../../tsup.config.js";

export default createTsupConfig({
	entry: ["src/index.ts", "src/browser.ts", "src/server.ts"],
	format: ["esm"],
	platform: "neutral",
	splitting: true
});
