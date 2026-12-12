import { fileURLToPath } from "node:url";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { defineConfig, loadEnv } from "vite";

import react from "@vitejs/plugin-react";

/** Builds the viewer separately from the dashboard and its authenticated sessions. */
export default defineConfig(({ mode }) => {
	const directory = fileURLToPath(new URL(".", import.meta.url));
	const environment = loadEnv(mode, directory, "");
	if (!process.env.TRANSCRIPTS_DATABASE_URL && environment.TRANSCRIPTS_DATABASE_URL) {
		process.env.TRANSCRIPTS_DATABASE_URL = environment.TRANSCRIPTS_DATABASE_URL;
	}

	return {
		envDir: directory,
		server: { host: "127.0.0.1", port: 3_003 },
		preview: { host: "127.0.0.1", port: 3_003 },
		plugins: [tanstackStart(), react()]
	};
});
