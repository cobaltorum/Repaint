import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const platform = process.platform;
const architecture = process.arch;

const target =
	platform === "win32" && architecture === "x64"
		? "win32-x64-msvc"
		: platform === "linux" && architecture === "x64"
			? "linux-x64-gnu"
			: platform === "linux" && architecture === "arm64"
				? "linux-arm64-gnu"
				: platform === "darwin" && architecture === "x64"
					? "darwin-x64"
					: platform === "darwin" && architecture === "arm64"
						? "darwin-arm64"
						: null;

if (!target) {
	throw new Error(`@repaint/automod-rs does not support ${platform}-${architecture}.`);
}

const binding = require(`./repaint_automod.${target}.node`);

/** What the engine couldn't do, and why. Its codes are described in index.d.ts. */
export class AutomodError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "AutomodError";
		this.code = code;
	}
}

export class Automod {
	_requests = new Requests();
	_threads;

	constructor(options = {}) {
		this._threads = new binding.Threads(
			answers => this._requests.settle(answers),
			options.threads
		);
	}

	async compile(config) {
		let compiled;
		const { memoryUsage } = await this._requests.start(id => {
			compiled = this._threads.compile(id, config);
			return Boolean(compiled);
		});

		return new AutomodRules(compiled, memoryUsage, this._requests);
	}

	stats() {
		return this._threads.stats();
	}
}

export class AutomodRules {
	constructor(compiled, memoryUsage, requests) {
		this._compiled = compiled;
		this._requests = requests;
		this.memoryUsage = memoryUsage;
	}

	async inspect(message) {
		const answer = await this._requests.start(id => this._compiled.inspect(id, message));

		return answer.inspection;
	}
}

/** Matches the threads' answers to the promises waiting on them. */
class Requests {
	_nextId = 0;
	_waiting = new Map();

	/** Starts a job, given its ID, and waits for its answer. */
	start(queue) {
		const id = (this._nextId = (this._nextId + 1) >>> 0);

		return new Promise((resolve, reject) => {
			if (queue(id)) this._waiting.set(id, { resolve, reject });
			else reject(new AutomodError("overloaded", "Too many messages are waiting."));
		});
	}

	settle(answers) {
		for (const answer of answers) {
			const { resolve, reject } = this._waiting.get(answer.id);

			this._waiting.delete(answer.id);
			if (answer.code) reject(new AutomodError(answer.code, answer.error));
			else resolve(answer);
		}
	}
}
