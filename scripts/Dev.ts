/// <reference types="bun" />
/**
 * Starts Repaint for local development, each service's output prefixed with its name. Ctrl+C stops
 * them all.
 *
 *   bun dev                    the bot and everything it needs, plus the dashboard
 *   bun dev bot dashboard      only the services named
 *   bun dev all                every service, including the website, transcripts and dev panel
 *   bun dev --node             the gateway and bot on Node instead of compiled ahead of time
 *
 * TypeScript services are compiled first. The gateway and bot are then built into executables by
 * Bun's ahead-of-time compiler, as in production; the other TypeScript services run from dist with
 * Node. Rust
 * services run their release executables, rebuilt when their sources are newer. The web apps run
 * their Vite dev servers.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { aotCommand, aotOutfile, requireAotBun, type AotServiceName } from "./Aot.ts";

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
	/** How it runs: a compiled Node entry, a Rust executable, or a Vite dev server. */
	readonly kind:
		| {
				readonly type: "node";
				readonly package: string;
				readonly entry: string;
				/** Built ahead of time, unless `--node` is passed. */
				readonly aot?: AotServiceName;
		  }
		| { readonly type: "rust"; readonly binary: string }
		| { readonly type: "vite" };
}

const SERVICES: readonly Service[] = [
	{
		name: "gateway",
		color: "\x1b[36m",
		folder: "repaint/backend/gateway",
		isDefault: true,
		kind: {
			type: "node",
			package: "@repaint/gateway",
			entry: "dist/index.js",
			aot: "gateway"
		}
	},
	{
		name: "messages",
		color: "\x1b[33m",
		folder: "repaint/message-ingestion",
		isDefault: true,
		kind: { type: "rust", binary: "repaint-messages" }
	},
	{
		name: "media",
		color: "\x1b[93m",
		folder: "repaint/media-ingestion",
		isDefault: true,
		kind: { type: "rust", binary: "repaint-media" }
	},
	{
		name: "automod",
		color: "\x1b[35m",
		folder: "repaint/automod-engine",
		isDefault: true,
		kind: { type: "rust", binary: "repaint-automod" }
	},
	{
		// The bot reads repaint.config.yml from where it runs.
		name: "bot",
		color: "\x1b[32m",
		folder: "repaint/backend/bot",
		isDefault: true,
		kind: {
			type: "node",
			package: "@repaint/repaint",
			entry: "dist/index.js",
			aot: "bot"
		}
	},
	{
		name: "dashboard",
		color: "\x1b[95m",
		folder: "repaint/dashboard",
		isDefault: true,
		kind: { type: "vite" }
	},
	{
		name: "website",
		color: "\x1b[96m",
		folder: "repaint/website",
		isDefault: false,
		kind: { type: "vite" }
	},
	{
		name: "transcripts",
		color: "\x1b[94m",
		folder: "repaint/transcripts",
		isDefault: false,
		kind: { type: "vite" }
	},
	{
		name: "devpanel",
		color: "\x1b[91m",
		folder: "repaint/devpanel",
		isDefault: false,
		kind: { type: "vite" }
	}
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
 * The newest modification time among a folder's files, skipping nothing but missing paths.
 *
 * @param path A file or folder.
 * @returns The newest time in milliseconds, or 0 when it doesn't exist.
 */
function newestChange(path: string): number {
	if (!existsSync(path)) return 0;

	const stats = statSync(path);
	if (!stats.isDirectory()) return stats.mtimeMs;

	let newest = 0;
	for (const entry of readdirSync(path))
		newest = Math.max(newest, newestChange(join(path, entry)));

	return newest;
}

/**
 * Whether a Rust service's executable is missing or older than its sources.
 *
 * @param service The service.
 * @param binary Its executable's file name.
 */
function needsBuild(service: Service, binary: string): boolean {
	const folder = join(root, service.folder);
	const built = newestChange(join(folder, "dist", binary + executable));
	const sources = Math.max(
		newestChange(join(folder, "src")),
		newestChange(join(folder, "Cargo.toml")),
		newestChange(join(folder, "Cargo.lock"))
	);

	return built === 0 || sources > built;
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

/**
 * A service's own .env. A compiled executable can't find it the way the service does, by its path
 * next to the code, so it's passed in. Like dotenv, it only fills in what's unset.
 *
 * @param service The service.
 */
async function dotEnv(service: Service): Promise<Record<string, string>> {
	const cwd = join(root, service.folder);
	const text = await Bun.file(join(cwd, ".env"))
		.text()
		.catch(() => "");
	const { parse } = createRequire(join(cwd, "package.json"))("dotenv") as {
		parse(source: string): Record<string, string>;
	};

	return parse(text);
}

const args = process.argv.slice(2);
const isAot = !args.includes("--node");

if (isAot) requireAotBun();

const chosen = chooseServices(args.filter(arg => arg !== "--node"));
const packages = chosen.flatMap(service =>
	service.kind.type === "node" ? [service.kind.package] : []
);

if (packages.length)
	await prepare(`Compiling ${packages.join(", ")}`, [
		bun,
		"x",
		"turbo",
		"compile",
		...packages.map(name => `--filter=${name}`)
	]);

for (const service of chosen)
	if (service.kind.type === "rust" && needsBuild(service, service.kind.binary))
		await prepare(
			`Building ${service.name}`,
			[bun, "run", "compile"],
			join(root, service.folder)
		);

// The executables built ahead of time, by service name.
const compiled = new Map<string, string>();

if (isAot)
	for (const service of chosen)
		if (service.kind.type === "node" && service.kind.aot) {
			await prepare(
				`Compiling ${service.name} ahead of time`,
				aotCommand(service.kind.aot)
			);
			compiled.set(service.name, aotOutfile(service.kind.aot) + executable);
		}

const environment = await serviceEnvironment();
const width = Math.max(...chosen.map(service => service.name.length));
let isStopping = false;

const running = await Promise.all(
	chosen.map(async service => {
		const cwd = join(root, service.folder);
		const executablePath = compiled.get(service.name);
		const command = executablePath
			? [executablePath]
			: service.kind.type === "node"
				? ["node", "--enable-source-maps", service.kind.entry]
				: service.kind.type === "rust"
					? [join(cwd, "dist", service.kind.binary + executable)]
					: [bun, "run", "dev"];
		const env = executablePath ? { ...(await dotEnv(service)), ...environment } : environment;

		const prefix = `${service.color}${service.name.padEnd(width)}${RESET} │ `;
		const child = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe", env });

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
