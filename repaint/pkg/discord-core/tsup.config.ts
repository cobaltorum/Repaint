import { createTsupConfig } from "../../../tsup.config.js";

// Splitting keeps one copy of the client and its structures shared by both entry points.
export default createTsupConfig({ entry: ["src/index.ts", "src/redis/index.ts"], splitting: true });
