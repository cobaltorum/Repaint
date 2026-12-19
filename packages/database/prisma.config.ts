import { config } from "dotenv";
import { defineConfig, env } from "prisma/config";
import { normalizePostgresSslMode } from "./src/index.js";

config({ path: new URL("../../repaint/backend/bot/.env", import.meta.url) });

export default defineConfig({
	schema: "prisma/schema.prisma",
	migrations: { path: "prisma/migrations" },
	datasource: { url: normalizePostgresSslMode(env("DATABASE_URL")) }
});
