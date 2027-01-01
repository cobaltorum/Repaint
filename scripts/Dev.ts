/// <reference types="bun" />
/**
 * Starts Repaint for local development, each service's output prefixed with its name. Ctrl+C stops
 * them all.
 *
 *   bun dev                    the core and everything it needs, plus the dashboard
 *   bun dev core dashboard     only the services named
 *   bun dev all                every service, including the website and dev panel
 *
 * The Rust services are built first and run their debug executables. The web apps run their Vite
 * dev servers, once the packages they use are compiled. Each reads the .env in its own folder.
 */
import { join } from "node:path";

// This file lives in scripts/, one folder below the repository root.
const root = join(import.meta.dir, "..");
// The Bun running this script, so children don't depend on PATH.
const bun = process.execPath;
const executable = process.platform === "win32" ? ".exe" : "";
const RESET = "\x1b[0m";

/**
 * A service to start.
 */
interface Service {
	readonly name: string;
	readonly color: string;
	/** Where it runs, from the repository root. */
	readonly folder: string;
	/** Started by `bun dev` with no names. */
	readonly isDefault: boolean;
	/** The Rust package to build and run. Services without one are Vite dev servers. */
	readonly binary?: string;
}

const SERVICES: readonly Service[] = [
	{
		name: "relay",
		color: "\x1b[36m",
		folder: "backend/relay",
		isDefault: true,
		binary: "repaint-relay"
	},
	{
		name: "media",
		color: "\x1b[93m",
		folder: "backend/media",
		isDefault: true,
		binary: "repaint-media"
	},
	{
		// The core reads repaint.config.yml from where it runs.
		name: "core",
		color: "\x1b[32m",
		folder: "backend/core",
		isDefault: true,
		binary: "repaint-core"
	},
	{ name: "dashboard", color: "\x1b[95m", folder: "frontend/dashboard", isDefault: true },
	{ name: "website", color: "\x1b[96m", folder: "frontend/website", isDefault: false },
	{ name: "devpanel", color: "\x1b[91m", folder: "frontend/devpanel", isDefault: false }
];

/**
 * The services asked for on the command line, or the default ones.
 */
function chooseServices(names: readonly string[]): readonly Service[] {
	if (names.length === 0) return SERVICES.filter(service => service.isDefault);
	if (names.includes("all")) return SERVICES;

	const unknown = names.filter(name => !SERVICES.some(service => service.name === name));

	if (unknown.length) {
		console.error(`Unknown service: ${unknown.join(", ")}.`);
		console.error(`Pick from: all, ${SERVICES.map(service => service.name).join(", ")}.`);
		process.exit(1);
	}

	return SERVICES.filter(service => names.includes(service.name));
}

/**
 * The environment the services get: this one, less what Bun loaded from the root .env. That file is
 * Docker Compose's, and its values would win over each service's own .env, which only fills in
 * what's unset.
 */
async function serviceEnvironment(): Promise<Record<string, string | undefined>> {
	const text = await Bun.file(join(root, ".env"))
		.text()
		.catch(() => "");
	const rootKeys = new Set(
		text
			.split(/\r?\n/)
			.map(line => /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=/.exec(line)?.[1])
			.filter(key => key !== undefined)
	);

	return {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !rootKeys.has(key))),
		FORCE_COLOR: "1"
	};
}

/**
 * Runs a step to completion with its output shown, and stops everything if it fails.
 *
 * @param label What the step is.
 * @param command The command.
 * @param cwd Where it runs.
 */
async function prepare(label: string, command: string[], cwd = root): Promise<void> {
	console.log(`\x1b[2m> ${label}${RESET}`);

	const step = Bun.spawn(command, { cwd, stdout: "inherit", stderr: "inherit" });

	if ((await step.exited) !== 0) {
		console.error(`${label} failed.`);
		process.exit(1);
	}
}

/**
 * Prints a process's output a line at a time, each line prefixed with its name.
 *
 * @param prefix The coloured name and separator.
 * @param stream Its output.
 */
async function relay(prefix: string, stream: ReadableStream<Uint8Array>): Promise<void> {
	const decoder = new TextDecoder();
	let pending = "";

	for await (const chunk of stream) {
		pending += decoder.decode(chunk, { stream: true });

		const lines = pending.split(/\r?\n/);

		pending = lines.pop() ?? "";
		for (const line of lines) console.log(prefix + line);
	}

	if (pending) console.log(prefix + pending);
}

/**
 * Stops a process and everything it started. On Windows a plain kill leaves Vite's own children
 * running, so the whole tree is ended with taskkill.
 *
 * @param child The process.
 */
function killTree(child: Bun.Subprocess): void {
	if (child.exitCode !== null) return;

	if (process.platform === "win32")
		Bun.spawnSync(["taskkill", "/pid", String(child.pid), "/t", "/f"], {
			stdout: "ignore",
			stderr: "ignore"
		});
	else child.kill("SIGINT");
}

const chosen = chooseServices(process.argv.slice(2));
const binaries = chosen.flatMap(service => service.binary ?? []);
const apps = chosen.filter(service => !service.binary);

if (binaries.length)
	await prepare(`Building ${binaries.join(", ")}`, [
		"cargo",
		"build",
		...binaries.flatMap(name => ["-p", name])
	]);

if (apps.length)
	await prepare("Compiling packages", [
		bun,
		"x",
		"turbo",
		"compile",
		...apps.map(app => `--filter=@repaint/${app.name}^...`)
	]);

const environment = await serviceEnvironment();
const width = Math.max(...chosen.map(service => service.name.length));
let isStopping = false;

const running = await Promise.all(
	chosen.map(async service => {
		const cwd = join(root, service.folder);
		const command = service.binary
			? [join(root, "target/debug", service.binary + executable)]
			: [bun, "run", "dev"];

		const prefix = `${service.color}${service.name.padEnd(width)}${RESET} │ `;
		const child = Bun.spawn(command, {
			cwd,
			stdout: "pipe",
			stderr: "pipe",
			env: environment
		});

		void relay(prefix, child.stdout);
		void relay(prefix, child.stderr);
		void child.exited.then(code => {
			if (!isStopping) console.log(`${prefix}\x1b[31mexited with ${code}${RESET}`);
		});

		return child;
	})
);

/**
 * Stops every process and exits, forcing it after five seconds.
 */
async function stop(): Promise<void> {
	if (isStopping) return;

	isStopping = true;
	console.log("\nStopping everything…");

	for (const child of running) killTree(child);
	setTimeout(() => process.exit(1), 5_000).unref();

	await Promise.all(running.map(child => child.exited));
	process.exit(0);
}

process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
